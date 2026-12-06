import { evalAgentCredentialEnv, type EvalConfig } from '@malm/eval-contracts';
import { resolveEvaluationEnvironment, resolveEvaluationSecrets } from '../credentials.ts';
import type { selectSavedReviews } from '../grading/review/select-reviews.ts';

const secretConfig = (config: EvalConfig) => {
  const names = new Set(config.agents.map(evalAgentCredentialEnv));
  const auth = config.interface.kind === 'mcp-http' ? config.interface.auth : undefined;
  if (auth) {
    names.add(auth.key_env);
  }
  const env: NonNullable<EvalConfig['env']> = {};
  for (const [name, reference] of Object.entries(config.env ?? {})) {
    if (names.has(name) || /(?:TOKEN|KEY|SECRET|PASSWORD|AUTH|CREDENTIAL)/iu.test(name)) {
      env[name] = reference;
    }
  }
  for (const name of names) {
    env[name] = config.env?.[name] ?? { kind: 'env', from_env: name };
  }
  return { agents: config.agents, env };
};

export const resolveReviewerCredential = (
  config: EvalConfig,
  reviewer: EvalConfig['agents'][number],
  environment: NodeJS.ProcessEnv,
) => {
  const name = evalAgentCredentialEnv(reviewer);
  return resolveEvaluationEnvironment(config, [name], environment)[name];
};

export const reviewerSecrets = async (
  selection: Awaited<ReturnType<typeof selectSavedReviews>>,
  environment: NodeJS.ProcessEnv,
) => [
  ...(await resolveEvaluationSecrets(secretConfig(selection.config), environment)),
  ...(await resolveEvaluationSecrets(secretConfig(selection.record.config), environment)),
];
