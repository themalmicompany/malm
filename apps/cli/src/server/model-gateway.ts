import { createHash, randomBytes } from 'node:crypto';
import {
  modelConfigSchema,
  modelOperationPath,
  type modelProviderConfigSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { serverError } from './failures.ts';

/** The private model gateway the chart runs; the port is fixed by the chart schema. */
export const modelGatewayPort = 3110;

/** The operator model configuration Secret the CLI creates in the release namespace. */
export const modelConfigSecretName = 'malm-model-config';
const modelConfigKey = 'gateway.json';

/**
 * The wire models one provider route may call. They are the models the local
 * evaluation fixtures run (`fixtures/local-eval-run` cases) and the docs name
 * for local runs, so a local server offers what an evaluation already uses.
 */
const providerModels = {
  anthropic: ['claude-sonnet-5-5'],
  openai: ['gpt-5.5', 'gpt-5.6-sol'],
  deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
} as const;

/** The vendor origin each provider route pins; the gateway accepts no other host. */
const providerOrigins = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com',
  deepseek: 'https://api.deepseek.com',
} as const;

export type ModelProviderKeys = {
  anthropic?: string;
  openai?: string;
  deepseek?: string;
};

export type ModelGatewayConfig = z.infer<typeof modelConfigSchema>;
type ModelProviderRoute = z.infer<typeof modelProviderConfigSchema>;

export const hasProviderKey = (keys: ModelProviderKeys): boolean =>
  keys.anthropic !== undefined || keys.openai !== undefined || keys.deepseek !== undefined;

/**
 * Build and validate the operator configuration. The signing key is generated
 * here, kept only in the returned object and the Secret manifest, and never
 * recorded, printed or passed as an argument.
 */
export const buildModelGatewayConfig = (keys: ModelProviderKeys): ModelGatewayConfig => {
  const providers: ModelProviderRoute[] = [];
  if (keys.anthropic) {
    providers.push({
      provider: 'anthropic',
      operation: 'messages',
      providerUrl: `${providerOrigins.anthropic}${modelOperationPath('messages')}`,
      providerKey: keys.anthropic,
      allowedModels: [...providerModels.anthropic],
    });
  }
  if (keys.openai) {
    providers.push({
      provider: 'openai',
      operation: 'responses',
      providerUrl: `${providerOrigins.openai}${modelOperationPath('responses')}`,
      providerKey: keys.openai,
      allowedModels: [...providerModels.openai],
    });
  }
  if (keys.deepseek) {
    providers.push({
      provider: 'deepseek',
      operation: 'chat-completions',
      providerUrl: `${providerOrigins.deepseek}${modelOperationPath('chat-completions')}`,
      providerKey: keys.deepseek,
      allowedModels: [...providerModels.deepseek],
    });
  }
  const parsed = modelConfigSchema.safeParse({
    signingKey: randomBytes(32).toString('base64url'),
    providers,
  });
  if (!parsed.success) {
    // The message names the invalid field only; never the value or the key.
    throw serverError(
      'MODEL_CONFIG_INVALID',
      'This CLI built a model gateway configuration the gateway would reject.',
      'Report this as a CLI bug. No model key was stored and no cluster change was made.',
      { fields: parsed.error.issues.map((issue) => issue.path.join('.')).join(',') },
    );
  }
  return parsed.data;
};

/**
 * The Secret manifest for kubectl's stdin. It uses `stringData`, so the key
 * material travels inside the JSON document rather than in the process argv.
 */
export const modelConfigManifest = (options: {
  name: string;
  namespace: string;
  labels: Record<string, string>;
  config: ModelGatewayConfig;
}): string =>
  `${JSON.stringify(
    {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: options.name,
        namespace: options.namespace,
        labels: options.labels,
      },
      type: 'Opaque',
      stringData: { [modelConfigKey]: JSON.stringify(options.config) },
    },
    null,
    2,
  )}\n`;

/** The first two octets of the private IPv4 ranges: 10/8, 172.16/12 and 192.168/16. */
const privatePrefix = /^(?:10\.\d+|172\.(?:1[6-9]|2\d|3[01])|192\.168)$/u;

/** The controller accepts only a private IPv4 gateway origin. */
const privateIpv4 = (value: string): boolean => {
  const octets = value.split('.');
  return (
    octets.length === 4 &&
    octets.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255) &&
    privatePrefix.test(octets.slice(0, 2).map(Number).join('.'))
  );
};

/** The IPv4 literal origin the controller calls, or a stable refusal. */
export const modelGatewayOrigin = (address: string): string => {
  const value = address.trim();
  if (!privateIpv4(value)) {
    throw serverError(
      'MODEL_GATEWAY_ADDRESS_INVALID',
      `The model gateway Service reported "${value}", which is not a private IPv4 address.`,
      'The controller only accepts a private IPv4 gateway origin. Check the cluster service CIDR, then run malm server up again.',
      { address: value },
    );
  }
  return `https://${value}:${String(modelGatewayPort)}`;
};

/** Identifies the provider routes and keys, whatever their order; it reveals neither. */
export const modelConfigRevision = (config: ModelGatewayConfig): string =>
  createHash('sha256')
    .update(
      JSON.stringify(
        [...config.providers].sort((a, b) =>
          `${a.provider}:${a.operation}` < `${b.provider}:${b.operation}` ? -1 : 1,
        ),
      ),
    )
    .digest('hex')
    .slice(0, 16);

/** Replace any configuration value that reaches captured tool output. */
export const redactModelConfig = (text: string, config: ModelGatewayConfig): string => {
  let redacted = text;
  for (const value of [config.signingKey, ...config.providers.map((route) => route.providerKey)]) {
    if (value) {
      redacted = redacted.replaceAll(value, '[redacted]');
    }
  }
  return redacted;
};
