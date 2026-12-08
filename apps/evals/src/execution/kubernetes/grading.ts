import { join, relative, dirname } from 'node:path';
import { readFile } from 'node:fs/promises';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import {
  automaticJudgmentStateSchema,
  controllerSavedRuntimeInvocationSchema,
  controllerSavedGradeReplySchema,
  controllerSavedTrialCheckpointSchema,
  savedCheckpointLimits,
  reviewAttemptSchema,
  runRecordSchema,
  trialRecordSchema,
} from '@malm/eval-contracts';
import { gradeAssignedTrials } from '../../grading/assigned/grade.ts';
import { readBoundedStdin } from '../../runtime/bounded-stdin.ts';
import { atomicFile } from '../../storage/io/atomic-file.ts';
import { reader } from '../../supervision/capture/files.ts';
import { boundedRuntimeScope } from './bounded-scope.ts';
import { childPodGreeting, isCredentialFreeChild } from './child-profile.ts';
import { judgeAssignedTrials } from '../../review/assigned/execute.ts';
import { executeKubernetesReview } from '../review/kubernetes/execute.ts';
import { reviewRuntimeRecipe } from '../review/runtime/prepare-runtime.ts';
import { readRuntimeImages, selectRuntimeImage } from '../../preparation/runtime/runtime-images.ts';
import { addControllerObservationCopies } from './observation-copies.ts';

const uid = process.getuid ? process.getuid() : undefined;
try {
  if (!isCredentialFreeChild(uid, Object.keys(process.env))) {
    throw new Error('Saved grading requires its unprivileged credential-free profile.');
  }
  const reviewing = process.argv[1]?.endsWith('/controller-judge.js') === true;
  const pod = process.env['MALM_CHILD_POD'] === '1';
  let limits: Awaited<ReturnType<typeof boundedRuntimeScope>>;
  let podProfile: 'offline' | 'online' = 'offline';
  /** The systemd child proves its private netns; a child pod's policy is the proof. */
  let privateNamespace = true;
  if (pod) {
    const greeting = await childPodGreeting({
      module: import.meta.url,
      uid,
      env: process.env,
      profiles: reviewing ? ['offline', 'online'] : ['offline'],
    });
    podProfile = greeting.profile === 'online' ? 'online' : 'offline';
    process.stdout.write(greeting.greeting + '\n');
    limits = greeting;
  } else {
    limits = await boundedRuntimeScope();
    const interfaces = (await readFile('/proc/self/net/dev', 'utf8'))
      .split('\n')
      .filter((line) => line.includes(':'))
      .map((line) => line.split(':')[0]?.trim());
    privateNamespace = !interfaces.some((name) => name !== 'lo');
    if (!reviewing && !privateNamespace) {
      throw new Error('Saved grading requires its private network namespace.');
    }
  }
  const text = await readBoundedStdin(
    2 * savedCheckpointLimits.metadata,
    'Saved grading metadata exceeds its allowance.',
  );
  const input = controllerSavedRuntimeInvocationSchema.parse(parseJson(text));
  if (reviewing !== (input.protocol === 'controller_saved_judge_v1')) {
    throw new Error('Saved action requires its matching sealed entry and isolation profile.');
  }
  if (
    reviewing &&
    pod &&
    (podProfile === 'online') !==
      (input.protocol === 'controller_saved_judge_v1' && input.recovery === undefined)
  ) {
    // A fresh review attaches to its own granted reviewer pod; a recovering review reads
    // the retained capture with the offline profile and no ServiceAccount token.
    throw new Error('Saved reviewing profile differs from its recovery state.');
  }
  if (input.protocol === 'controller_saved_judge_v1' && input.recovery && !privateNamespace) {
    throw new Error('Reviewer reconstruction requires its offline profile.');
  }
  const baseline = input.baseline ?? input.source;
  let attempt = input.baseline?.attempt ?? input.source.attempts[0];
  const gradePath = `grades/${input.revision.trial_id}/${input.revision.grade_id}.json`;
  if (!attempt || baseline.files.some((file) => file.path === gradePath)) {
    throw new Error('Saved grading requires an unused allocated grade revision.');
  }
  const trialRecord = attempt.record;
  const source = await reader(input.directory, []);
  const checkOriginal = async () => {
    for (const file of baseline.files) {
      const body = await source.read(file.path);
      if (!body || body.length !== file.bytes || sha256(body) !== file.sha256) {
        throw new Error('Saved grading source bytes changed.');
      }
    }
  };
  try {
    await checkOriginal();
    const execution = baseline.files.find((file) => file.path === 'execution.json');
    const trial = baseline.files.find((file) => file.path === trialRecord);
    if (!execution || !trial) {
      throw new Error('Saved grading needs the original execution and trial records.');
    }
    const stop = new AbortController();
    process.once('SIGTERM', () => {
      stop.abort();
    });
    process.once('SIGINT', () => {
      stop.abort();
    });
    const assigned = {
      execution_id: input.scope.execution_id,
      execution_sha256: execution.sha256,
      trials: [
        {
          ...input.revision,
          trial_sha256: trial.sha256,
          ...(attempt.judge_state ? { judge_state: attempt.judge_state } : {}),
        },
      ],
    };
    let revisions;
    const reviewerCapture = { uncertain: false };
    if (input.protocol === 'controller_saved_judge_v1') {
      if (!attempt.judge_state) {
        throw new Error('Saved reviewing needs its frozen independent-review state.');
      }
      const catalog = await readRuntimeImages();
      const result = await judgeAssignedTrials(
        input.directory,
        {
          execution_id: assigned.execution_id,
          execution_sha256: assigned.execution_sha256,
          request_id: input.scope.request_id,
          reviewer: input.reviewer,
          trials: [
            { ...input.revision, trial_sha256: trial.sha256, source_state: attempt.judge_state },
          ],
        },
        {
          signal: stop.signal,
          environment: { MALM_REVIEWER_NONCE: input.model_nonce },
          modelCredentials: [
            {
              trial_id: input.revision.trial_id,
              attempt: input.revision.attempt,
              credential_env: 'MALM_REVIEWER_NONCE',
              base_url: input.model_base_url,
            },
          ],
          prepareRuntime: async (reviewer) => {
            const recipe = await reviewRuntimeRecipe(reviewer);
            const image = selectRuntimeImage(catalog.images, 'judge', [
              `${reviewer.kind}@${recipe.clientVersion}`,
            ]);
            if (
              image.reference !== recipe.image ||
              !input.placement.intent.image.endsWith('@' + image.image_id)
            ) {
              throw new Error(
                'Reviewer placement differs from its sealed CI recipe and release catalog.',
              );
            }
            return {
              image_id: image.image_id,
              client_version: recipe.clientVersion,
              rewardkit_version: '0.2.3',
            };
          },
          execute: async (job) => {
            let response;
            try {
              response = await executeKubernetesReview(job, {
                directory: input.directory,
                python: input.python,
                placement: input.placement,
                ...(input.recovery ? { recovery: input.recovery } : {}),
              });
            } catch (error) {
              reviewerCapture.uncertain = true;
              throw error;
            }
            reviewerCapture.uncertain ||= response.retryable === false;
            return response;
          },
        },
      );
      if (reviewerCapture.uncertain) {
        throw new Error(
          'Reviewer transport/capture is uncertain; preserve the original workspace without publication or replay.',
        );
      }
      const state = result.states[0];
      if (result.states.length !== 1 || !state || state.trial_id !== input.revision.trial_id) {
        throw new Error('Reviewer state differs from its assigned trial.');
      }
      attempt = { ...attempt, judge_state: { path: state.path, sha256: state.sha256 } };
      revisions = result.revisions;
    } else {
      revisions = await gradeAssignedTrials(input.directory, assigned, stop.signal);
    }
    const revision = revisions[0];
    if (
      revisions.length !== 1 ||
      !revision ||
      relative(input.directory, revision.path) !== gradePath
    ) {
      throw new Error('Saved grading returned a different grade allocation.');
    }
    await checkOriginal();
    const keep = new Set<string>();
    let observationSnapshot: string | undefined;
    if (attempt.judge_state) {
      keep.add(attempt.judge_state.path);
      const bytes = await source.read(attempt.judge_state.path);
      if (!bytes || bytes.length > 1024 ** 2) {
        throw new Error('Saved independent review state is missing or oversized.');
      }
      const state = automaticJudgmentStateSchema.parse(parseJson(bytes.toString('utf8')));
      observationSnapshot = state.snapshot?.path;
      for (const review of state.reviews) {
        if (review.path) {
          keep.add(review.path);
          const body = await source.read(review.path);
          if (!body || body.length > 1024 ** 2) {
            throw new Error('Saved review metadata is missing or oversized.');
          }
          const record = reviewAttemptSchema.parse(parseJson(body.toString('utf8')));
          if (record.raw_output !== 'raw-output.txt' || record.logs !== 'reviewer.log') {
            throw new Error('Saved review paths differ from the native reviewer contract.');
          }
          for (const file of [
            'prompt.md',
            'schema.json',
            record.raw_output,
            record.logs,
            ...(record.usage['session_usage'] === 'session-usage.json'
              ? ['session-usage.json']
              : []),
          ]) {
            keep.add(join(dirname(review.path), file));
          }
        }
      }
    }
    const files = new Map(input.source.files.map((file) => [file.path, file]));
    if (observationSnapshot) {
      const [executionBytes, trialBytes] = await Promise.all([
        source.read(execution.path),
        source.read(trial.path),
      ]);
      if (!executionBytes || !trialBytes) {
        throw new Error('Saved grading needs its frozen execution and trial records.');
      }
      const executionRecord = runRecordSchema.parse(parseJson(executionBytes.toString('utf8')));
      const trialRecordValue = trialRecordSchema.parse(parseJson(trialBytes.toString('utf8')));
      await addControllerObservationCopies(source, files, {
        snapshotPath: observationSnapshot,
        config: executionRecord.config,
        scenarioId: trialRecordValue.scenario_id,
      });
    }
    for (const path of keep) {
      const body = await source.read(path);
      if (
        !body ||
        body.length > 64 * 1024 ** 2 ||
        (input.protocol === 'controller_saved_judge_v1' &&
          body.includes(Buffer.from(input.model_nonce)))
      ) {
        throw new Error(
          'Saved review evidence is missing, oversized or contains its forwarding nonce.',
        );
      }
      files.set(path, { path, sha256: sha256(body), bytes: body.length });
    }
    const bytes = await source.read(gradePath);
    if (!bytes || bytes.length > 1024 ** 2 || sha256(bytes) !== revision.sha256) {
      throw new Error('Saved grade changed after grading.');
    }
    files.set(gradePath, {
      path: gradePath,
      sha256: revision.sha256,
      bytes: bytes.length,
    });
    const manifest = controllerSavedTrialCheckpointSchema.parse({
      ...input.scope,
      protocol: 'controller_saved_trial_v1',
      action: reviewing ? 'judge' : 'grade',
      source_checkpoint: input.source_checkpoint,
      source: input.source,
      attempt: { ...attempt, grade: gradePath },
      files: [...files.values()],
    });
    const encoded = canonicalJson(toJsonValue(manifest));
    if (encoded.bytes.length > savedCheckpointLimits.metadata) {
      throw new Error('Saved grading checkpoint exceeds its metadata allowance.');
    }
    const path = join(input.directory, 'saved-grading.json');
    await atomicFile(path, encoded.bytes);
    process.stdout.write(
      JSON.stringify(
        controllerSavedGradeReplySchema.parse({
          path,
          sha256: encoded.hash,
          bytes: encoded.bytes.length,
          resources: {
            ...limits.bounds,
            memory_peak: (await readFile(join(limits.cgroup, 'memory.peak'), 'utf8')).trim(),
          },
        }),
      ) + '\n',
    );
  } finally {
    await source.close();
  }
} catch (error) {
  process.stderr.write(
    JSON.stringify({
      error: 'CONTROLLER_SAVED_GRADE_FAILED',
      message: error instanceof Error ? error.message : String(error),
    }) + '\n',
  );
  process.exitCode = 1;
}
