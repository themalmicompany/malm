import { join } from 'node:path';
import { parseJson, resourceIdSchema } from '@malm/contracts';

import {
  automaticJudgmentStateSchema,
  type EvalRunRecord,
  type TrialRecord,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { judgeStateReferenceSchema } from './state-reference.schema.ts';
import { evidenceDigest } from '../../evidence/review/package-evidence.ts';
import { readArtifact, readEvidenceJson } from '../../evidence/utils/read-evidence-file.ts';

/** Select only the current execution. Historical or superseded reviews cannot attach to a rerun. */
export const readAutomaticJudgeState = async (
  directory: string,
  execution: EvalRunRecord,
  trial: TrialRecord,
  reference?: z.infer<typeof judgeStateReferenceSchema>,
) => {
  const original = join(
    'judgments',
    trial.trial_id,
    'executions',
    trial.harbor_trial_id ?? 'not-started',
    'state.json',
  );
  const selected = reference ? judgeStateReferenceSchema.parse(reference) : undefined;
  const path = selected?.path ?? original;
  if (selected && path !== original) {
    const prefix = original.slice(0, -'state.json'.length) + 'revisions/';
    const id = path.slice(prefix.length).replace(/\.json$/u, '');
    if (!resourceIdSchema.safeParse(id).success || path !== `${prefix}${id}.json`) {
      return {
        status: 'unavailable' as const,
        path,
        reason: 'Review revision is outside this task execution.',
      };
    }
  }
  const read = async () => {
    if (!selected) {
      return readEvidenceJson(
        directory,
        path,
        automaticJudgmentStateSchema,
        execution.status === 'running',
      );
    }
    const bytes = await readArtifact(directory, path);
    if (bytes.status !== 'available') {
      return bytes;
    }
    if (evidenceDigest(bytes.data) !== selected.sha256) {
      return { status: 'unavailable' as const, path, reason: 'Review revision bytes changed.' };
    }
    try {
      return {
        status: 'available' as const,
        path,
        data: automaticJudgmentStateSchema.parse(parseJson(bytes.data.toString('utf8'))),
      };
    } catch {
      return { status: 'unavailable' as const, path, reason: 'Invalid review revision.' };
    }
  };
  const source = await read();
  if (source.status !== 'available') {
    return source;
  }
  const scenario = execution.config.scenarios.find((entry) => entry.id === trial.scenario_id);
  const ids = source.data.reviews.map((review) => review.expectation_id);
  const expected = scenario?.expectations?.map((expectation) => expectation.id) ?? [];
  if (
    source.data.execution_id !== execution.execution_id ||
    source.data.trial_id !== trial.trial_id ||
    source.data.task_execution_id !== trial.harbor_trial_id ||
    source.data.status === 'superseded' ||
    new Set(ids).size !== ids.length ||
    ids.length !== expected.length ||
    ids.some((id) => !expected.includes(id))
  ) {
    return {
      status: 'unavailable' as const,
      path,
      reason: 'The review state does not match the current task execution and saved expectations.',
    };
  }
  return source;
};
