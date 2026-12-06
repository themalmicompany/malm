import { connectionFilesSchema, connectionRedactionValues } from '@malm/contracts';
import type { EvalConfig, TrialRecord } from '@malm/eval-contracts';
import {
  loadEvaluationEnvironment,
  requiredEvaluationEnvironmentNames,
  resolveEvaluationEnvironment,
  resolvePublicRedactionSecrets,
} from '../../credentials.ts';
import { assignedEnvironmentConfig } from './work.ts';
import type { TrialModelCredential } from './assignment.schema.ts';

export const prepareExecutionEnvironment = async (
  directory: string,
  config: EvalConfig,
  attempts: TrialRecord[],
  assigned?: Record<string, string>,
  modelCredentials?: TrialModelCredential[],
) => {
  const configuredEnvironment = assigned ?? (await loadEvaluationEnvironment(directory)).values;
  const hostEnvironment = assigned ?? process.env;
  const scoped = assigned ? assignedEnvironmentConfig(config, attempts) : config;
  const environment = resolveEvaluationEnvironment(
    scoped,
    requiredEvaluationEnvironmentNames(scoped),
    configuredEnvironment,
  );
  const secrets = await resolvePublicRedactionSecrets(config, {
    ...hostEnvironment,
    ...environment,
  });
  if (hostEnvironment['MALM_CONNECTION_FILES']) {
    secrets.push(
      ...Object.values(
        connectionFilesSchema.parse(JSON.parse(hostEnvironment['MALM_CONNECTION_FILES'])),
      ),
    );
  }
  for (const binding of modelCredentials ?? []) {
    const value = hostEnvironment[binding.credential_env];
    if (!value?.trim()) {
      throw new Error('An assigned per-trial model credential is unavailable.');
    }
    secrets.push(value);
  }
  return {
    configuredEnvironment,
    hostEnvironment,
    environment,
    secrets: connectionRedactionValues(secrets),
  };
};
