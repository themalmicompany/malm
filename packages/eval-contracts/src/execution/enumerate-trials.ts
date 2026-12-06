import type { EvalConfig } from '../config/eval-config.schema.ts';
import type { TrialRecord } from './trial-record.schema.ts';

export const trialMatrixSize = (config: EvalConfig) => {
  const size = config.scenarios.length * config.agents.length * config.settings.repetitions;
  if (!Number.isSafeInteger(size) || size < 1) {
    throw new RangeError('Trial matrix must have a positive safe integer size.');
  }
  return size;
};

/** Address one trial without allocating the rest of its frozen matrix. */
export const trialAt = (executionId: string, config: EvalConfig, ordinal: number): TrialRecord => {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= trialMatrixSize(config)) {
    throw new RangeError('Trial ordinal is outside the frozen matrix.');
  }
  const agentCount = config.agents.length;
  const repetitions = config.settings.repetitions;
  const scenarioIndex = Math.floor(ordinal / repetitions / agentCount);
  const codingAgentIndex = Math.floor(ordinal / repetitions) % agentCount;
  const repetition = (ordinal % repetitions) + 1;
  const scenario = config.scenarios[scenarioIndex];
  if (!scenario) {
    throw new RangeError('Trial scenario is outside the frozen matrix.');
  }
  return {
    trial_id: `scenario-${String(scenarioIndex)}-coding-agent-${String(codingAgentIndex)}-repeat-${String(repetition)}`,
    execution_id: executionId,
    attempt: 1,
    scenario_id: scenario.id,
    coding_agent_index: codingAgentIndex,
    repetition,
    status: 'queued',
  };
};

/** Resolve only canonical identities within this configuration. */
export const trialOrdinal = (config: EvalConfig, id: string) => {
  const match = /^scenario-(0|[1-9]\d*)-coding-agent-(0|[1-9]\d*)-repeat-([1-9]\d*)$/u.exec(id);
  if (!match) {
    return undefined;
  }
  const scenario = Number(match[1]);
  const agent = Number(match[2]);
  const repetition = Number(match[3]);
  if (
    ![scenario, agent, repetition].every(Number.isSafeInteger) ||
    scenario >= config.scenarios.length ||
    agent >= config.agents.length ||
    repetition > config.settings.repetitions
  ) {
    return undefined;
  }
  return (scenario * config.agents.length + agent) * config.settings.repetitions + repetition - 1;
};

export const trialForId = (executionId: string, config: EvalConfig, id: string) => {
  const ordinal = trialOrdinal(config, id);
  return ordinal === undefined ? undefined : trialAt(executionId, config, ordinal);
};

export const enumerateTrials = (executionId: string, config: EvalConfig): TrialRecord[] =>
  Array.from({ length: trialMatrixSize(config) }, (_, ordinal) =>
    trialAt(executionId, config, ordinal),
  );
