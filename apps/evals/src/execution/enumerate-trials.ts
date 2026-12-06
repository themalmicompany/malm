import type { EvalRunRecord, TrialRecord } from '@malm/eval-contracts';
import { enumerateTrials } from '@malm/eval-contracts';
export { enumerateTrials } from '@malm/eval-contracts';

export const getExecutionTrials = (
  record: Pick<EvalRunRecord, 'execution_id' | 'config' | 'trials'>,
): TrialRecord[] =>
  record.trials
    ? record.trials.map((trial) => ({
        ...trial,
        execution_id: record.execution_id,
        attempt: 1,
        status: 'queued',
      }))
    : enumerateTrials(record.execution_id, record.config);
