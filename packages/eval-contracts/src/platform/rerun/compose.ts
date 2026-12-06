import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { checkpointFileSchema, workerCheckpointSchema } from '../checkpoint.schema.ts';
import { workerRerunCheckpointSchema } from './checkpoint.schema.ts';
import type { workerSavedCheckpointSchema } from './checkpoint.schema.ts';
import type { rerunWorkRequestSchema } from '../execution.schema.ts';

export const rerunTaskFilePath = (request: string, path: string) =>
  /^(?:trials\/|grades\/|judgments\/|results\/revisions\/)/u.test(path)
    ? path
    : `actions/${request}/${path}`;

export const composeRerunCheckpoint = (
  baseline: z.infer<typeof workerSavedCheckpointSchema>,
  task: z.infer<typeof workerCheckpointSchema>,
  work: z.infer<typeof rerunWorkRequestSchema>,
  execution: z.infer<typeof checkpointFileSchema>,
) => {
  const reject = () => {
    throw new Error('Rerun checkpoint differs from its baseline or allocated task scope.');
  };
  if (
    canonicalJson(toJsonValue(baseline)).hash !== work.baseline.manifest_sha256 ||
    baseline.org_id !== task.org_id ||
    baseline.evaluation_id !== task.evaluation_id ||
    baseline.execution_id !== task.execution_id ||
    baseline.owner_epoch >= task.owner_epoch ||
    baseline.action_revision >= work.action_revision ||
    task.action_revision !== work.action_revision ||
    task.request_id !== work.request_id ||
    task.request_id === baseline.request_id ||
    baseline.config_sha256 !== task.config_sha256 ||
    baseline.input_sha256 !== task.input_sha256 ||
    baseline.preparation_sha256 !== task.preparation_sha256 ||
    !['completed', 'failed', 'cancelled'].includes(baseline.status) ||
    !['completed', 'failed', 'cancelled', 'unknown'].includes(task.status) ||
    baseline.attempts.some((trial) => ['queued', 'running'].includes(trial.status)) ||
    task.attempts.some((trial) => ['queued', 'running'].includes(trial.status)) ||
    task.attempts.length !== work.rerun_trials.length ||
    execution.path !== 'execution.json' ||
    work.rerun_trials.some(
      (trial) =>
        !baseline.attempts.some(
          (old) => old.trial_id === trial.trial_id && old.attempt < trial.attempt,
        ) ||
        !task.attempts.some(
          (current) => current.trial_id === trial.trial_id && current.attempt === trial.attempt,
        ),
    )
  ) {
    reject();
  }
  const selected = new Map(work.rerun_trials.map((trial) => [trial.trial_id, trial]));
  const files = new Map(baseline.files.map((file) => [file.path, file]));
  const oldExecution = files.get('execution.json');
  if (!oldExecution) {
    return reject();
  }
  const oldPath = `actions/${baseline.request_id}/result-execution.json`;
  const existing = files.get(oldPath);
  if (existing && !isDeepStrictEqual(existing, { ...oldExecution, path: oldPath })) {
    reject();
  }
  files.set(oldPath, { ...oldExecution, path: oldPath });
  files.set('execution.json', execution);
  for (const file of task.files) {
    const parts = file.path.split('/');
    if (
      (parts[0] === 'trials' &&
        (parts[2] !== 'attempts' ||
          !selected.has(parts[1] ?? '') ||
          parts[3] !== String(selected.get(parts[1] ?? '')?.attempt))) ||
      (['grades', 'judgments'].includes(parts[0] ?? '') && !selected.has(parts[1] ?? '')) ||
      !/^(?:trials\/|grades\/|judgments\/|execution\.json$|execution\/|evidence\/|results\/|runtime\.json$)/u.test(
        file.path,
      )
    ) {
      reject();
    }
    const path = rerunTaskFilePath(work.request_id, file.path);
    const previous = files.get(path);
    if (previous && !isDeepStrictEqual(previous, { ...file, path })) {
      reject();
    }
    files.set(path, { ...file, path });
  }
  const preserved = { ...task };
  delete preserved.redaction_checked;
  delete preserved.ephemeral_redaction_sha256;
  return workerRerunCheckpointSchema.parse({
    ...preserved,
    kind: 'rerun',
    baseline: work.baseline,
    task_checkpoint: task,
    ...(baseline.redaction_checked && task.redaction_checked
      ? {
          redaction_checked: true,
          ephemeral_redaction_sha256: [
            ...new Set([
              ...(baseline.ephemeral_redaction_sha256 ?? []),
              ...(task.ephemeral_redaction_sha256 ?? []),
            ]),
          ].sort(),
        }
      : {}),
    attempts: baseline.attempts.map(
      (trial) => task.attempts.find((next) => next.trial_id === trial.trial_id) ?? trial,
    ),
    files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
  });
};
