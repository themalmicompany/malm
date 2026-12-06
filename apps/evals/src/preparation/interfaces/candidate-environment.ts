import { evalAgentCredentialEnv } from '@malm/eval-contracts';
import type { EvalConfig } from '@malm/eval-contracts';

import { resolveEvaluationEnvironment } from '../../credentials.ts';

/** Candidate settings exclude model-provider credentials and unresolved connections. */
export const candidateEnvironmentNames = (config: EvalConfig) => {
  const modelCredentialNames = new Set(config.agents.map(evalAgentCredentialEnv));
  return Object.keys(config.env ?? {}).filter(
    (name) =>
      !modelCredentialNames.has(name) &&
      !(config.env?.[name] !== undefined && config.env[name].kind === 'connection'),
  );
};

export const resolveCandidateEnvironment = (
  config: EvalConfig,
  environment: NodeJS.ProcessEnv = process.env,
): Record<string, string> =>
  resolveEvaluationEnvironment(config, candidateEnvironmentNames(config), environment);
