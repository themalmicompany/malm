import { evalAgentCredentialEnv, type EvalConfig } from '@malm/eval-contracts';
import { readWorkflowEnvironment } from './workflow-environment.ts';
import { evalErrors, EvaluationError } from './execution/errors.ts';

export const resolveEvaluationSecrets = (
  config: Pick<EvalConfig, 'env' | 'agents'>,
  environment: NodeJS.ProcessEnv = process.env,
) => {
  const secrets = Object.entries(config.env ?? {})
    .map(([name, value]) => environment['from_env' in value ? value.from_env : name])
    .filter((value): value is string => Boolean(value));
  return Promise.resolve(secrets);
};

export const resolvePublicRedactionSecrets = async (
  config: Pick<EvalConfig, 'env' | 'agents'> & Partial<Pick<EvalConfig, 'interface'>>,
  environment: NodeJS.ProcessEnv = process.env,
) => {
  const names = new Set(config.agents.map(evalAgentCredentialEnv));
  const auth = config.interface?.kind === 'mcp-http' ? config.interface.auth : undefined;
  if (auth) {
    names.add(auth.key_env);
  }
  const credentialName =
    /(?:^|_)(?:KEY|TOKEN|PASSWORD|SECRET|CREDENTIALS?|AUTH|COOKIE|PAT)(?:_FILE)?$/iu;
  const env = Object.fromEntries(
    Object.entries(config.env ?? {}).filter(
      ([name, reference]) =>
        names.has(name) ||
        credentialName.test(name) ||
        'secret' in reference ||
        credentialName.test(reference.from_env),
    ),
  );
  for (const name of names) {
    env[name] ??= { kind: 'env', from_env: name };
  }
  return resolveEvaluationSecrets({ agents: config.agents, env }, environment);
};

export const requiredEvaluationEnvironmentNames = (config: EvalConfig): string[] => {
  const auth = config.interface.kind === 'mcp-http' ? config.interface.auth : undefined;
  return [
    ...new Set([
      ...Object.keys(config.env ?? {}),
      ...config.agents.map((agent) => evalAgentCredentialEnv(agent)),
      ...(auth ? [auth.key_env] : []),
    ]),
  ];
};

/** The host variable that supplies one config env name. */
const hostVariable = (config: EvalConfig, name: string) => {
  const configured = config.env?.[name];
  return configured && 'from_env' in configured ? configured.from_env : name;
};

export const resolveEvaluationEnvironment = (
  config: EvalConfig,
  names: string[],
  environment: NodeJS.ProcessEnv = process.env,
): Record<string, string> => {
  const resolved: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of names) {
    const environmentVariable = hostVariable(config, name);
    const value = environment[environmentVariable];
    if (!value?.trim()) {
      missing.push(environmentVariable);
    } else {
      resolved[name] = value;
    }
  }
  if (missing.length) {
    throw new EvaluationError(evalErrors.missingEnvironmentValues([...new Set(missing)]));
  }
  return resolved;
};

export const loadEvaluationEnvironment = async (
  directory: string,
  environment: NodeJS.ProcessEnv = process.env,
) => {
  try {
    return await readWorkflowEnvironment(directory, environment);
  } catch {
    throw new EvaluationError({
      code: 'EVAL_ENVIRONMENT_FILE_UNREADABLE',
      stage: 'readiness',
      message: 'The evaluation .env file could not be read.',
      hint: 'Use a regular readable .env file beside eval.json, smaller than 1 MiB. Symlinks are not supported. Correct permissions or the file and retry setup.',
      context: { path: directory },
    });
  }
};
