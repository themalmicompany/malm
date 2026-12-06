import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import {
  gradeSchema,
  enumerateTrials,
  evaluationResultsArtifactSchema,
  runRecordSchema,
  trialRecordSchema,
  controllerTrialCheckpointSchema,
  controllerRuntimeGroupId,
  controllerComputeWorkspace,
  computeCaptureDirectory,
} from '@malm/eval-contracts';
import type { workerCheckpointSchema } from '@malm/eval-contracts';
import { durableDirectory } from '../journal.ts';
import {
  collectionSchema,
  trialCollectionSchema,
  CaptureError,
  currentRevisionSchema,
  resultManifestSchema,
  rawDiagnosticPolicySchema,
} from './capture.schema.ts';
import type { Collection, TrialCollection } from './capture.schema.ts';
import type { z } from 'zod';
import { digest, publishSpool, reader } from './files.ts';
import { inventory } from './inventory.ts';
import { retainGrade } from './closure.ts';
import { retainRecoveryMinimum } from './minimum/recovery.ts';
import { readTrialExecutionFailure } from './trial-failure.ts';

const invalid = () => new CaptureError('TRIAL_CHECKPOINT_SCOPE_INVALID');
const collectNativeCheckpoint = async <
  T extends
    z.infer<typeof workerCheckpointSchema> | z.infer<typeof controllerTrialCheckpointSchema>,
>(
  input: Collection | TrialCollection,
  schema: z.ZodType<T>,
) => {
  let phase: ConstructorParameters<typeof CaptureError>[1] = 'invocation';
  let source: Awaited<ReturnType<typeof reader>> | undefined;
  try {
    const request =
      'controller_directory' in input
        ? trialCollectionSchema.parse(input)
        : collectionSchema.parse(input);
    const identity = request.identity;
    const compute = 'controller_directory' in request && request.compute_workspace === true;
    const group = 'controller_directory' in request ? request.runtime_group : undefined;
    const groupTrial = group ? request.selected_trials[0] : undefined;
    const expectedDirectory = compute
      ? join(controllerComputeWorkspace, 'run')
      : 'controller_directory' in request
        ? join(
            request.controller_directory,
            ...(group
              ? ['groups', identity.execution_id, controllerRuntimeGroupId(group)]
              : [
                  'runs',
                  identity.execution_id,
                  request.identity.trial_id,
                  String(request.identity.attempt),
                ]),
            'runtime',
            'run',
          )
        : `/var/lib/malm/work/orgs/${identity.org_id}/evaluations/${identity.evaluation_id}/executions/${identity.execution_id}/epochs/${String(identity.owner_epoch)}`;
    const expectedSpool =
      'controller_directory' in request
        ? compute
          ? join(computeCaptureDirectory(request.identity), 'checkpoint')
          : join(
              request.controller_directory,
              'runs',
              identity.execution_id,
              request.identity.trial_id,
              String(request.identity.attempt),
              'capture-runtime',
              'checkpoint',
            )
        : undefined;
    if (
      ('controller_directory' in request &&
        (compute
          ? request.controller_directory !== controllerComputeWorkspace
          : resolve(request.controller_directory) !== request.controller_directory ||
            (request.controller_directory !== '/var/lib/malm-controller' &&
              basename(request.controller_directory) !== request.identity.controller_id))) ||
      request.directory !== expectedDirectory ||
      (expectedSpool && request.spool_directory !== expectedSpool) ||
      (group &&
        (!('controller_id' in identity) ||
          !group.some(
            (scope) =>
              scope.org_id === identity.org_id &&
              scope.execution_id === identity.execution_id &&
              scope.request_id === identity.request_id &&
              scope.controller_id === identity.controller_id &&
              scope.controller_epoch === identity.controller_epoch &&
              scope.trial_id === identity.trial_id &&
              scope.attempt === identity.attempt,
          ))) ||
      resolve(request.spool_directory) !== request.spool_directory ||
      request.spool_directory.startsWith(`${request.directory}/`) ||
      request.spool_directory === request.directory ||
      new Set(request.selected_trials.map((trial) => trial.trial_id)).size !==
        request.selected_trials.length
    ) {
      throw invalid();
    }
    phase = 'execution';
    source = await reader(request.directory, request.secrets);
    const files = inventory(source);
    let execution = group
      ? runRecordSchema.parse(
          parseJson((await source.read('execution.json'))?.toString('utf8') ?? 'null'),
        )
      : await files.json('execution.json', runRecordSchema);
    const fingerprints = new Set(
      request.secrets.filter(Boolean).map((secret) => digest(Buffer.from(secret))),
    );
    const rawDiagnostics = (execution.redaction_sha256 ?? []).every((hash) =>
      fingerprints.has(hash),
    );
    const ephemeral = new Set(
      (request.ephemeral_secrets ?? []).map((secret) => digest(Buffer.from(secret))),
    );
    if ([...ephemeral].some((hash) => !fingerprints.has(hash))) {
      throw invalid();
    }
    if (
      execution.execution_id !== identity.execution_id ||
      execution.evaluation_id !== identity.evaluation_id ||
      canonicalJson(toJsonValue(execution.config)).hash !== identity.config_sha256 ||
      canonicalJson(toJsonValue(execution.candidate)).hash !== identity.preparation_sha256 ||
      (!group && identity.status === 'completed' && execution.status !== 'completed') ||
      !isDeepStrictEqual(
        [...(execution.selected_trial_ids ?? [])].sort(),
        (group ?? request.selected_trials).map((trial) => trial.trial_id).sort(),
      )
    ) {
      throw invalid();
    }
    const matrix = execution.trials ?? enumerateTrials(identity.execution_id, execution.config);
    for (const selected of request.selected_trials) {
      const frozen = matrix.find((trial) => trial.trial_id === selected.trial_id);
      if (
        !frozen ||
        frozen.scenario_id !== selected.scenario_id ||
        frozen.coding_agent_index !== selected.coding_agent_index ||
        frozen.repetition !== selected.repetition
      ) {
        throw invalid();
      }
    }
    if (group) {
      const selected = groupTrial;
      if (
        !selected ||
        !('trial_id' in identity) ||
        selected.trial_id !== identity.trial_id ||
        selected.attempt !== identity.attempt
      ) {
        throw invalid();
      }
      execution = runRecordSchema.parse({
        ...execution,
        status: identity.status === 'unknown' ? 'running' : identity.status,
        trials: matrix.filter((trial) => trial.trial_id === selected.trial_id),
        selected_trial_ids: [selected.trial_id],
        failure: undefined,
        finished_at: undefined,
        finalization_errors: undefined,
        grading_errors: undefined,
      });
      files.generated('execution.json', Buffer.from(canonicalJson(toJsonValue(execution)).bytes));
    }
    phase = 'result';
    const pointer = group
      ? await source.read('results/current.json', true)
      : await files.add('results/current.json', undefined, true);
    const resultManifest = pointer
      ? await (async () => {
          const current = currentRevisionSchema.parse(parseJson(pointer.toString('utf8')));
          const prefix = `results/revisions/${current.revision}`;
          const manifestPath = `${prefix}/manifest.json`;
          const manifest = group
            ? resultManifestSchema.parse(
                parseJson((await files.source.read(manifestPath))?.toString('utf8') ?? 'null'),
              )
            : await files.json(manifestPath, resultManifestSchema);
          if (
            manifest.revision !== current.revision ||
            manifest.execution_id !== identity.execution_id
          ) {
            throw invalid();
          }
          if (groupTrial) {
            const trace = manifest.files.find(
              (file) => file.path === `traces/${groupTrial.trial_id}.json`,
            );
            if (trace) {
              await files.required(`${prefix}/${trace.path}`, trace.sha256);
            }
            return manifest;
          }
          for (const file of manifest.files) {
            if (
              !['report.html', 'results.json'].includes(file.path) &&
              !/^traces\/scenario-\d+-coding-agent-\d+-repeat-\d+\.json$/u.test(file.path)
            ) {
              throw invalid();
            }
            await files.required(`${prefix}/${file.path}`, file.sha256);
          }
          if (
            !manifest.files.some((file) => file.path === 'report.html') ||
            !manifest.files.some((file) => file.path === 'results.json')
          ) {
            throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
          }
          const result = await files.json(
            `${prefix}/results.json`,
            evaluationResultsArtifactSchema,
          );
          if (
            result.execution.execution_id !== identity.execution_id ||
            result.evaluation_id !== identity.evaluation_id
          ) {
            throw invalid();
          }
          await files.add(`${prefix}/report-state.json`, undefined, true);
          return manifest;
        })()
      : null;
    const attempts = [];
    for (const selected of request.selected_trials) {
      phase = 'trial';
      const recordPath = `trials/${selected.trial_id}/attempts/${String(selected.attempt)}/trial.json`;
      const trial = await files.json(recordPath, trialRecordSchema);
      if (
        trial.execution_id !== identity.execution_id ||
        !isDeepStrictEqual(
          {
            trial_id: trial.trial_id,
            attempt: trial.attempt,
            scenario_id: trial.scenario_id,
            coding_agent_index: trial.coding_agent_index,
            repetition: trial.repetition,
          },
          selected,
        ) ||
        (group && identity.status === 'completed' && trial.status !== 'completed') ||
        (trial.harbor_directory &&
          trial.harbor_directory !==
            join(
              request.directory,
              `trials/${trial.trial_id}/attempts/${String(trial.attempt)}/evidence/harbor/${trial.trial_id}__a${String(trial.attempt)}`,
            ))
      ) {
        throw invalid();
      }
      const candidates = [];
      for (const name of await source.list(`grades/${trial.trial_id}`)) {
        if (!name.endsWith('.json')) {
          continue;
        }
        const path = `grades/${trial.trial_id}/${name}`;
        const body = await source.read(path);
        if (!body) {
          throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
        }
        const grade = gradeSchema.parse(parseJson(body.toString('utf8')));
        if (
          name !== `${grade.grade_id}.json` ||
          grade.execution_id !== identity.execution_id ||
          grade.trial_id !== trial.trial_id
        ) {
          throw invalid();
        }
        if (grade.basis?.task_execution_id === (trial.harbor_trial_id ?? null)) {
          candidates.push({ path, grade, sha256: digest(body) });
        }
      }
      candidates.sort(
        (a, b) =>
          b.grade.created_at.localeCompare(a.grade.created_at) ||
          b.grade.grade_id.localeCompare(a.grade.grade_id),
      );
      const pinned = resultManifest?.trials.find((entry) => entry.trial_id === trial.trial_id);
      if (pinned && pinned.attempt !== trial.attempt) {
        throw invalid();
      }
      const chosen = pinned
        ? candidates.find((item) => item.grade.grade_id === pinned.grade_id)
        : candidates[0];
      if (
        (pinned?.grade_id && !chosen) ||
        (identity.status === 'completed' && trial.status === 'completed' && !chosen)
      ) {
        throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
      }
      if (chosen) {
        const scenario = execution.config.scenarios.find(
          (item) => item.id === selected.scenario_id,
        );
        if (!isDeepStrictEqual(chosen.grade.checks.requirements, scenario?.requirements)) {
          throw invalid();
        }
        await files.required(chosen.path, chosen.sha256);
      }
      phase = 'grading';
      const gradeState = await retainGrade(
        files,
        identity.execution_id,
        trial,
        chosen?.grade ?? null,
      );
      if (rawDiagnostics && trial.harbor_directory) {
        const harbor = `trials/${trial.trial_id}/attempts/${String(trial.attempt)}/evidence/harbor/${trial.trial_id}__a${String(trial.attempt)}`;
        for (const path of [
          'trial.log',
          'kubernetes-launch.json',
          'kubernetes-runtime.json',
          'stdio-readiness.json',
          'steps/task/malm-outcome.json',
          'steps/debrief/agent/trajectory.json',
          'steps/debrief/agent/claude-code.txt',
        ]) {
          await files.add(`${harbor}/${path}`, undefined, 'diagnostic');
        }
      }
      phase = 'recovery';
      const failure = await readTrialExecutionFailure(
        (path) => files.source.read(path, 'diagnostic'),
        trial,
        `trials/${trial.trial_id}/attempts/${String(trial.attempt)}/evidence/harbor/${trial.trial_id}__a${String(trial.attempt)}`,
        request.secrets,
      );
      attempts.push({
        trial_id: trial.trial_id,
        attempt: trial.attempt,
        status: trial.status,
        record: recordPath,
        grade: chosen?.path ?? null,
        ...(failure ? { failure } : {}),
        ...(gradeState ? { judge_state: gradeState } : {}),
        recovery: await retainRecoveryMinimum(files, execution, trial, identity.owner_epoch),
      });
    }
    phase = 'publish';
    const manifest = schema.parse({
      ...identity,
      ...(execution.redaction_sha256 !== undefined && rawDiagnostics
        ? {
            redaction_checked: true,
            ephemeral_redaction_sha256: [...new Set(execution.redaction_sha256)]
              .filter((hash) => ephemeral.has(hash))
              .sort(),
          }
        : {}),
      attempts,
      files: [...files.files]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, body]) => ({ path, bytes: body.length, sha256: digest(body) })),
    });
    const serialized = Buffer.from(canonicalJson(toJsonValue(manifest)).bytes);
    if (serialized.length > 262144) {
      throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
    }
    await durableDirectory(
      dirname(request.spool_directory),
      'controller_directory' in request ? dirname(request.spool_directory) : undefined,
    );
    await publishSpool(request.spool_directory, files.files, serialized);
    return {
      directory: request.spool_directory,
      manifest,
      sha256: digest(serialized),
      raw_diagnostics: rawDiagnosticPolicySchema.parse(
        rawDiagnostics ? 'included_when_available' : 'omitted_missing_redaction_values',
      ),
    };
  } catch (error) {
    throw new CaptureError(
      error instanceof CaptureError ? error.code : 'TRIAL_CHECKPOINT_INCOMPLETE',
      phase,
    );
  } finally {
    await source?.close();
  }
};

export const collectTrialCheckpoint = (input: TrialCollection) =>
  collectNativeCheckpoint(input, controllerTrialCheckpointSchema);
