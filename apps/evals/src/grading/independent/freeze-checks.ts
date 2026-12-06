import { v4 as randomUUID } from 'uuid';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { EvalRunRecord, TrialRecord, CheckFinding } from '@malm/eval-contracts';
import { parseJson } from '@malm/contracts';
import { taskEvidenceHandoffSchema } from '@malm/eval-contracts';
import { verifyReviewEvidence } from '../review/validate-review.ts';
import { harborEvidenceLayout } from '../../evidence/harbor/evidence-layout.ts';
import { resolveEvidencePath } from '../../evidence/utils/read-evidence-file.ts';
import { readGradingEvidence } from '../../evidence/read-grade-evidence.ts';
import { gradeTrial } from '../grade-trial.ts';
import { evidenceDigest } from '../../evidence/review/package-evidence.ts';
import { frozenChecksSchema } from './frozen-checks.schema.ts';

/** Grade captured original bytes before sanitization, then seal safe findings against their snapshot. */
export const freezeIndependentChecks = async (input: {
  directory: string;
  run: EvalRunRecord;
  trial: TrialRecord;
  snapshot: { directory: string; sha256: string };
  outputPath: string;
  redact: (value: string) => string;
}) => {
  const manifest = await verifyReviewEvidence(input.snapshot.directory, input.snapshot.sha256);
  if (
    manifest.execution_id !== input.run.execution_id ||
    manifest.trial_id !== input.trial.trial_id ||
    !input.trial.harbor_directory
  ) {
    throw new Error('Frozen check evidence belongs to another trial.');
  }
  const view = await mkdtemp(join(tmpdir(), 'malm-frozen-checks-'));
  try {
    const sources = new Map(
      manifest.sources.map((source, index) => [source.original.path, { source, index }]),
    );
    for (const source of manifest.sources) {
      if (source.status !== 'available' || source.role === 'task') {
        continue;
      }
      const target = resolve(view, source.original.path);
      const path = relative(view, target);
      if (!path || isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) {
        throw new Error('A frozen source has an unsafe original path.');
      }
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const original = await readFile(
        await resolveEvidencePath(input.directory, source.original.path),
      );
      if (evidenceDigest(original) !== source.original_sha256) {
        throw new Error(
          'The original check evidence changed after capture or lacks its captured digest.',
        );
      }
      await writeFile(target, original, { flag: 'wx', mode: 0o600 });
    }
    const harbor = relative(input.directory, input.trial.harbor_directory);
    // An empty recorder directory is retained as an unavailable source, not as a
    // file. Recreate it so a completed trial with zero invocations needs a
    // readable recorder set but still distinguishes it from a missing setup.
    const recorderDirectory = join(
      harbor,
      harborEvidenceLayout.taskAgentDirectory,
      'cli-invocations',
    );
    const recorderSource = sources.get(input.redact(recorderDirectory));
    if (
      recorderSource?.source.status === 'unavailable' &&
      recorderSource.source.reason === 'The retained directory is empty.'
    ) {
      await mkdir(join(view, recorderDirectory), { recursive: true, mode: 0o700 });
    }
    const handoff = taskEvidenceHandoffSchema.parse(
      parseJson(
        await readFile(
          await resolveEvidencePath(view, join(harbor, 'steps/task/malm-outcome.json')),
          'utf8',
        ),
      ),
    );
    if (
      handoff.task_execution_id !== input.trial.harbor_trial_id ||
      handoff.trial_id !== input.trial.trial_id ||
      handoff.execution_id !== input.run.execution_id
    ) {
      throw new Error('Frozen checks must use this exact task execution.');
    }
    const observations = await readGradingEvidence(view, input.run, {
      ...input.trial,
      status: handoff.outcome,
      harbor_directory: join(view, harbor),
    });
    if (handoff.capture_gaps.length) {
      observations.call_coverage = 'partial';
    }
    const reference = (ref: CheckFinding['evidence'][number]): CheckFinding['evidence'][number] => {
      const retained = sources.get(ref.path);
      return retained?.source.status === 'available'
        ? {
            ...ref,
            path: join(relative(input.directory, input.snapshot.directory), retained.source.path),
          }
        : {
            path: join(relative(input.directory, input.snapshot.directory), 'manifest.json'),
            pointer: retained ? `/sources/${String(retained.index)}` : '/sources',
          };
    };
    for (const call of [
      ...observations.shell,
      ...observations.cli,
      ...observations.mcp,
      ...(observations.native_tools ?? []),
    ]) {
      call.evidence = call.evidence.map(reference);
      for (const ordering of call.ordering ?? []) {
        ordering.evidence = ordering.evidence.map(reference);
      }
    }
    for (const file of observations.files) {
      file.evidence = file.evidence.map(reference);
    }
    observations.call_count_evidence = observations.call_count_evidence.map(reference);
    const scenario = input.run.config.scenarios.find(
      (entry) => entry.id === input.trial.scenario_id,
    );
    if (!scenario) {
      throw new Error('The saved scenario is missing.');
    }
    const frozen = frozenChecksSchema.parse({
      version: 1,
      task_execution_id: handoff.task_execution_id,
      task_outcome: handoff.outcome,
      evidence_sha256: input.snapshot.sha256,
      checks: gradeTrial(input.run.execution_id, input.trial.trial_id, scenario, observations).grade
        .checks,
      limitations: [
        ...new Set([
          ...manifest.limitations,
          ...observations.limitations,
          ...observations.files.flatMap((file) => (file.limitation ? [file.limitation] : [])),
        ]),
      ],
    });
    await verifyReviewEvidence(input.snapshot.directory, input.snapshot.sha256);
    const safe = frozenChecksSchema.parse(parseJson(input.redact(JSON.stringify(frozen))));
    const body = JSON.stringify(safe, null, 2) + '\n';
    const pending = `${input.outputPath}.${randomUUID()}.pending`;
    await mkdir(dirname(input.outputPath), { recursive: true, mode: 0o700 });
    await writeFile(pending, body, { flag: 'wx', mode: 0o600 });
    await rename(pending, input.outputPath);
    return { path: relative(input.directory, input.outputPath), sha256: evidenceDigest(body) };
  } finally {
    await rm(view, { recursive: true, force: true });
  }
};
