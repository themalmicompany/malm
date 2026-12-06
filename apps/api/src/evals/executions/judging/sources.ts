import { parseJson, resourceIdSchema, ApiError } from '@malm/contracts';

import {
  automaticJudgmentStateSchema,
  trialRecordSchema,
  type EvalConfig,
  type workerSavedCheckpointSchema,
  type executionGradeRequestSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { ObjectStore } from '@malm/object-storage';

/** Pin only unresolved reviews belonging to the selected stopped task attempts. */
export const selectJudgeSources = async (
  baseline: Pick<
    z.infer<typeof workerSavedCheckpointSchema>,
    'execution_id' | 'redaction_checked' | 'files' | 'attempts'
  >,
  trials: z.infer<typeof executionGradeRequestSchema>['trials'],
  config: EvalConfig,
  store: Pick<ObjectStore, 'readVerified'>,
  bucket: string,
  prefix: string,
  signal: AbortSignal,
) => {
  const invalid = () =>
    new ApiError(
      409,
      'REVIEW_SOURCE_UNAVAILABLE',
      'Select unresolved reviews from verified stopped task evidence.',
    );
  if (!baseline.redaction_checked) {
    throw invalid();
  }
  const read = async <T extends z.ZodType>(path: string, schema: T) => {
    const file = baseline.files.find((file) => file.path === path);
    if (!file || file.bytes > 1024 ** 2) {
      throw invalid();
    }
    const stream = await store.readVerified(
      { bucket, key: `${prefix}/objects/${file.sha256}`, ...file },
      signal,
    );
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        if (!Buffer.isBuffer(chunk)) {
          throw invalid();
        }
        chunks.push(chunk);
      }
      return schema.parse(parseJson(Buffer.concat(chunks).toString('utf8')));
    } finally {
      stream.destroy();
    }
  };
  let reviews = 0;
  const selected = [];
  for (const requested of trials) {
    signal.throwIfAborted();
    const attempt = baseline.attempts.find(
      (attempt) => attempt.trial_id === requested.trial_id && attempt.attempt === requested.attempt,
    );
    if (!attempt || ['queued', 'running'].includes(attempt.status)) {
      throw invalid();
    }
    const trial = await read(attempt.record, trialRecordSchema);
    const scenario = config.scenarios.find((scenario) => scenario.id === trial.scenario_id);
    if (
      trial.execution_id !== baseline.execution_id ||
      trial.trial_id !== requested.trial_id ||
      trial.attempt !== requested.attempt ||
      !trial.harbor_trial_id ||
      !scenario
    ) {
      throw invalid();
    }
    const root = `judgments/${trial.trial_id}/executions/${trial.harbor_trial_id}/`;
    const path = attempt.judge_state?.path ?? `${root}state.json`;
    const reference = baseline.files.find((file) => file.path === path);
    const revision = path.slice(`${root}revisions/`.length).replace(/\.json$/u, '');
    if (
      !reference ||
      (path !== `${root}state.json` &&
        (!resourceIdSchema.safeParse(revision).success ||
          path !== `${root}revisions/${revision}.json`))
    ) {
      throw invalid();
    }
    const state = await read(path, automaticJudgmentStateSchema);
    const expected = scenario.expectations ?? [];
    const { snapshot, checks } = state;
    if (!snapshot || !checks) {
      throw invalid();
    }
    if (
      state.execution_id !== trial.execution_id ||
      state.trial_id !== trial.trial_id ||
      state.task_execution_id !== trial.harbor_trial_id ||
      state.status === 'superseded' ||
      checks.path !== `${root}checks.json` ||
      !snapshot.path.startsWith(`judgments/${trial.trial_id}/`) ||
      !baseline.files.some(
        (file) => file.path === `${snapshot.path}/manifest.json` && file.sha256 === snapshot.sha256,
      ) ||
      !baseline.files.some((file) => file.path === checks.path && file.sha256 === checks.sha256) ||
      new Set(state.reviews.map((review) => review.expectation_id)).size !== expected.length ||
      state.reviews.length !== expected.length ||
      state.reviews.some(
        (review) => !expected.some((expectation) => expectation.id === review.expectation_id),
      )
    ) {
      throw invalid();
    }
    const pending = state.reviews.filter((review) => review.status !== 'completed').length;
    if (!pending) {
      throw invalid();
    }
    reviews += pending;
    selected.push({ ...requested, source_state: { path, sha256: reference.sha256 } });
  }
  if (!reviews) {
    throw invalid();
  }
  return { trials: selected, reviews };
};
