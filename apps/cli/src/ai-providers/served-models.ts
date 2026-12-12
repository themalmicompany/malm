import { pricePageSchema, priceQuerySchema } from '@malm/eval-contracts';
import { loadAccount } from '../api-client/account.ts';
import { readApiJson } from '../api-client/client.ts';
import { serverError } from '../server/failures.ts';
import type { K3dServerState } from '../server/server.schema.ts';
import { k3dTarget } from '../server/lifecycle/names.ts';
import { readModelConfigSecret } from '../server/lifecycle/secrets/model-config.ts';
import type { runProcess } from '../server/process.ts';
import {
  invalidArguments,
  providerLabels,
  readProviderKey,
  type AiProvider,
} from './provider-key.ts';

/**
 * Each added model must be one the local server prices for this provider, so
 * its calls are metered. Errors never echo the value, which may be a mistyped key.
 */
export const requirePricedModels = async (
  record: K3dServerState,
  provider: AiProvider,
  models: readonly string[],
) => {
  if (models.length === 0) {
    return;
  }
  const account = await loadAccount({ profile: record.profile, allowLoopbackHttp: true });
  for (const model of models) {
    const query = priceQuerySchema.safeParse({ provider, model, limit: 1 });
    if (!query.success) {
      throw invalidArguments(
        'A --model value is not a valid model ID.',
        `Run malm models list --provider ${provider} and pass an ID it shows.`,
      );
    }
    const search = new URLSearchParams({ provider, model, limit: '1' });
    const page = await readApiJson(
      account.origin,
      account.key,
      `/v1/orgs/${account.identity.organization.id}/models?${search.toString()}`,
      pricePageSchema,
    );
    if (page.items.length === 0) {
      throw serverError(
        'AI_PROVIDER_MODEL_UNKNOWN',
        `A --model value is not a model the local server prices for ${providerLabels[provider]}, so nothing was changed.`,
        `Run malm models list --provider ${provider} and pass an ID it shows.`,
      );
    }
  }
};

export type AddSource = {
  fromEnv: string | true | undefined;
  interactive: boolean;
  models: readonly string[];
};

/** A configured provider takes more models without its key again; any other add reads a key. */
export const keyFor = async (
  provider: AiProvider,
  source: AddSource,
  stored: { run: typeof runProcess; record: K3dServerState },
) => {
  if (source.models.length > 0 && source.fromEnv === undefined) {
    const current =
      stored.record.model_config_secret_created === true
        ? (await readModelConfigSecret(stored.run, k3dTarget())).providers.find(
            (route) => route.provider === provider,
          )
        : undefined;
    if (current) {
      return current.providerKey;
    }
  }
  return readProviderKey(provider, source);
};
