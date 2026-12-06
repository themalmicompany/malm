import type { EvalConfig, EvalRunRecord, TrialRecord } from '@malm/eval-contracts';
import { evalAgentCredentialEnv, trialRecordSchema, trialForId } from '@malm/eval-contracts';
import { assignedConcurrencySchema } from './assignment.schema.ts';

export const executionConcurrency = (requested: number, effective?: number) => {
  const value = assignedConcurrencySchema.parse(effective ?? requested);
  if (value > requested) {
    throw new Error('Effective concurrency cannot exceed the accepted execution configuration.');
  }
  return value;
};

export const assignedAttempts = (
  record: Pick<EvalRunRecord, 'execution_id' | 'config' | 'trials'>,
  attempts: TrialRecord[],
) => {
  const selected = attempts.map((trial) => trialRecordSchema.parse(trial));
  const expected = record.trials && new Map(record.trials.map((trial) => [trial.trial_id, trial]));
  if (
    !selected.length ||
    new Set(selected.map((trial) => trial.trial_id)).size !== selected.length ||
    selected.some((trial) => {
      const entry = expected
        ? expected.get(trial.trial_id)
        : trialForId(record.execution_id, record.config, trial.trial_id);
      return (
        trial.execution_id !== record.execution_id ||
        trial.status !== 'queued' ||
        !entry ||
        entry.scenario_id !== trial.scenario_id ||
        entry.coding_agent_index !== trial.coding_agent_index ||
        entry.repetition !== trial.repetition
      );
    })
  ) {
    throw new Error('Assigned attempts differ from the frozen execution matrix.');
  }
  return selected;
};

export const assignedEnvironmentConfig = (config: EvalConfig, attempts: TrialRecord[]) => {
  const selected = new Set(attempts.map((trial) => trial.coding_agent_index));
  const agents = config.agents.filter((_agent, index) => selected.has(index));
  const activeCredentials = new Set(agents.map(evalAgentCredentialEnv));
  const unusedCredentials = new Set(
    config.agents.map(evalAgentCredentialEnv).filter((name) => !activeCredentials.has(name)),
  );
  return {
    ...config,
    agents: agents,
    env: Object.fromEntries(
      Object.entries(config.env ?? {}).filter(([name]) => !unusedCredentials.has(name)),
    ),
  };
};
