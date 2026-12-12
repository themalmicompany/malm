import { createHttpClient } from '@malm/http-client';
import { Readable } from 'node:stream';
import type { z } from 'zod';
import type { modelProviderConfigSchema } from '@malm/eval-contracts';
import { modelChunkSchema, providerErrorSchema } from './gateway.schema.ts';
import { parseJson } from '@malm/contracts';
import { ModelError, modelFailure } from './limits.ts';

type Accounting = {
  chunk: (bytes: Uint8Array) => void;
  finish: (complete: boolean) => Promise<void>;
};

type ProviderResponse = {
  status: number;
  headers: Record<string, unknown>;
  body: Readable;
};

const providerKeyVariables: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
};
const errorBodyLimit = 4096;
const creditMessageLimit = 200;
const errorBodyTimeoutMs = 3000;

/** Read at most a few KiB of an untrusted upstream error body. */
const readErrorBody = async (body: Readable): Promise<string> => {
  const chunks: Buffer[] = [];
  let size = 0;
  // A stalled body must not hold the request: destroying it ends the loop below.
  const timer = setTimeout(() => body.destroy(), errorBodyTimeoutMs);
  try {
    for await (const value of body) {
      const chunk = Buffer.from(modelChunkSchema.parse(value));
      chunks.push(chunk);
      size += chunk.length;
      if (size >= errorBodyLimit) {
        break;
      }
    }
  } catch {
    // An unreadable body only loses the optional explanation.
  } finally {
    clearTimeout(timer);
    body.destroy();
  }
  return Buffer.concat(chunks).subarray(0, errorBodyLimit).toString('utf8');
};

/** OpenAI billing `error.code` values; `insufficient_quota` can also be `error.type`. */
const openAiBillingCodes = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'api_key_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
]);

/** The provider's error document, or undefined when the body is not one. */
const parsedProviderError = (text: string) => {
  try {
    return providerErrorSchema.safeParse(parseJson(text)).data?.error;
  } catch {
    // Not JSON: only a bare 402 can still be credit.
    return undefined;
  }
};

const providerErrorFields = (text: string) => {
  const error = parsedProviderError(text);
  return { message: error?.message ?? '', type: error?.type ?? '', code: error?.code ?? '' };
};

const spendLimitText = /spend limit|usage limits/iu;

type UpstreamRefusal = { status: number; headers: Record<string, unknown> };

/** Anthropic's tier spend cap: a 429 without `retry-after` that names the limit. */
const anthropicSpendCap = (upstream: UpstreamRefusal, message: string, provider: string) =>
  provider === 'anthropic' &&
  upstream.status === 429 &&
  upstream.headers['retry-after'] === undefined &&
  spendLimitText.test(message);

/**
 * Anthropic answers an empty account with 400 "Your credit balance is too low",
 * a 400 at an organization or workspace spend limit, and a 429 without
 * `retry-after` at the tier spend cap. OpenAI uses the billing codes above,
 * and DeepSeek 402 "Insufficient Balance". A 429 with `retry-after`, 503 or
 * 529 is transient and stays retryable.
 */
const creditExhausted = (
  upstream: UpstreamRefusal,
  error: ReturnType<typeof providerErrorFields>,
  provider: string,
) =>
  upstream.status === 402 ||
  openAiBillingCodes.has(error.type) ||
  openAiBillingCodes.has(error.code) ||
  (upstream.status === 400 &&
    /credit balance is too low|spend limit|usage limits/iu.test(error.message)) ||
  anthropicSpendCap(upstream, error.message, provider);

/** The sanitized credit explanation for a provider refusal, or undefined when it is not one. */
const creditMessage = (
  upstream: { status: number; text: string; headers: Record<string, unknown> },
  route: { provider: string; providerKey: string },
): string | undefined => {
  const error = providerErrorFields(upstream.text);
  if (!creditExhausted(upstream, error, route.provider)) {
    return undefined;
  }
  // Provider text is untrusted: drop control characters, redact our key, cap the size.
  const clean = error.message
    .replaceAll(route.providerKey, '[redacted]')
    .replaceAll(/\p{Cc}/gu, ' ')
    .slice(0, creditMessageLimit);
  return clean || 'The provider account has no remaining credit.';
};

/** The content type to forward, or undefined for a response the gateway must classify. */
const forwardedType = (response: ProviderResponse, stream: boolean) => {
  const upstream = response.headers['content-type'];
  // The provider's own 413 reaches the caller unchanged: the gateway sets no size limit.
  if (response.status === 413) {
    return typeof upstream === 'string' ? upstream : 'application/json';
  }
  const expected = stream ? 'text/event-stream' : 'application/json';
  const encoding = response.headers['content-encoding'];
  return response.status === 200 &&
    String(upstream).startsWith(expected) &&
    (!encoding || encoding === 'identity')
    ? expected
    : undefined;
};

/** How the gateway classifies and relays one upstream call. */
type UpstreamCall = {
  stream: boolean;
  signal: AbortSignal;
  accounting?: Accounting | undefined;
  /** Plan calls map a few upstream refusals to actionable stable codes. */
  planAuth: boolean;
  /** The operator route, so an echoed key never reaches an error message. */
  route?: { provider: string; providerKey: string } | undefined;
};

/** The operator key's own 401 or 403, reported without the upstream message. */
const providerKeyRefusal = (status: number, provider: string) => {
  const variable = providerKeyVariables[provider] ?? 'the provider API key variable';
  // Never copy the upstream message: OpenAI echoes a masked part of the key.
  return new ModelError(
    status === 401 ? 'MODEL_PROVIDER_AUTH_REJECTED' : 'MODEL_PROVIDER_PERMISSION_DENIED',
    {
      provider: {
        status,
        message:
          status === 401
            ? `The model provider rejected the configured API key (HTTP 401). Check ${variable}, then run malm server down and malm server up.`
            : `The configured API key lacks permission for this model or workspace (HTTP 403). Use a key with access, then run malm server down and malm server up.`,
      },
    },
  );
};

/** Classify a failed operator-key call: a rejected key or exhausted credit, else undefined. */
const operatorRefusal = async (
  response: ProviderResponse,
  route: { provider: string; providerKey: string },
) => {
  const status = response.status;
  if (status === 401 || status === 403) {
    response.body.destroy();
    return providerKeyRefusal(status, route.provider);
  }
  const text = await readErrorBody(response.body);
  const credit = creditMessage({ status, text, headers: response.headers }, route);
  return credit
    ? new ModelError('MODEL_PROVIDER_CREDIT_EXHAUSTED', { provider: { status, message: credit } })
    : undefined;
};

/** A plan call's 401 and 429 get actionable codes; anything else is unavailable. */
const planRefusalCode = (status: number) =>
  status === 401
    ? 'PLAN_AUTH_REJECTED'
    : status === 429
      ? 'PLAN_RATE_LIMITED'
      : 'MODEL_UNAVAILABLE';

/** The error for an upstream response the gateway does not forward. */
const refusedResponse = async (response: ProviderResponse, call: UpstreamCall) => {
  if (!call.planAuth && call.route?.providerKey && response.status !== 200) {
    const refusal = await operatorRefusal(response, call.route);
    if (refusal) {
      return refusal;
    }
  }
  response.body.destroy();
  // Never copy the upstream body into the error: it can echo the caller's credential.
  return new ModelError(call.planAuth ? planRefusalCode(response.status) : 'MODEL_UNAVAILABLE');
};

/** Relay the upstream body chunk by chunk, settling usage once and following the caller's abort. */
const relayBody = (upstream: Readable, call: Pick<UpstreamCall, 'signal' | 'accounting'>) => {
  const { signal, accounting } = call;
  let settling: Promise<void> | undefined;
  const settle = (complete: boolean) => {
    settling ??= (accounting?.finish(complete) ?? Promise.resolve()).catch(() => {
      console.error(JSON.stringify({ event: 'model_usage_capture_failed' }));
    });
    return settling;
  };
  const output = Readable.from(
    (async function* () {
      let complete = false;
      try {
        for await (const value of upstream) {
          const chunk = modelChunkSchema.parse(value);
          accounting?.chunk(chunk);
          yield chunk;
        }
        complete = true;
      } catch (error) {
        if (error instanceof ModelError) {
          throw error;
        }
        throw modelFailure(signal);
      } finally {
        upstream.destroy();
        await settle(complete);
      }
    })(),
  );
  const abort = () => {
    output.destroy(modelFailure(signal));
    upstream.destroy();
  };
  signal.addEventListener('abort', abort, { once: true });
  output.on('error', () => {});
  output.on('close', () => {
    signal.removeEventListener('abort', abort);
    upstream.destroy();
    void settle(false);
  });
  if (signal.aborted) {
    abort();
  }
  return output;
};

/** Validate and wrap one upstream response as the gateway's own response stream. */
const streamResponse = async (response: ProviderResponse, call: UpstreamCall) => {
  const contentType = forwardedType(response, call.stream);
  if (!contentType) {
    throw await refusedResponse(response, call);
  }
  return { status: response.status, contentType, body: relayBody(response.body, call) };
};

/** Any failure other than a classified model error becomes the caller's abort or a transient failure. */
const classifiedFailure = (error: unknown, signal: AbortSignal) =>
  error instanceof ModelError ? error : modelFailure(signal);

export const forwardProvider = async (
  config: z.infer<typeof modelProviderConfigSchema>,
  request: {
    body: string;
    stream: boolean;
    version?: string | undefined;
    beta?: string | undefined;
    signal: AbortSignal;
    accounting?: Accounting | undefined;
  },
) => {
  const { body, signal } = request;
  try {
    const response = await createHttpClient(new URL(config.providerUrl).origin)(
      new URL(config.providerUrl).pathname + new URL(config.providerUrl).search,
      {
        method: 'POST',
        signal,
        timeoutMs: null,
        body,
        maxRequestBytes: Buffer.byteLength(body),
        headers: {
          'content-type': 'application/json',
          ...(config.operation === 'messages'
            ? {
                'x-api-key': config.providerKey,
                // The caller's own version and betas, so hosted and beta features behave as direct.
                'anthropic-version': request.version ?? '2023-06-01',
                ...(request.beta ? { 'anthropic-beta': request.beta } : {}),
              }
            : { authorization: `Bearer ${config.providerKey}` }),
        },
      },
    );
    return await streamResponse(response, { ...request, planAuth: false, route: config });
  } catch (error) {
    throw classifiedFailure(error, signal);
  }
};

/** The one fixed host and path each plan passthrough reaches: Claude plan messages, ChatGPT plan Codex responses. */
const planProviders = {
  anthropic: { origin: 'https://api.anthropic.com', path: '/v1/messages' },
  openai: { origin: 'https://chatgpt.com', path: '/backend-api/codex/responses' },
} as const;

/**
 * Forward a plan call to its plan's one fixed host with the caller's own
 * credential headers. It never adds the operator key and never reads a host or
 * path from the request or configuration.
 */
export const forwardPlanProvider = async (
  provider: keyof typeof planProviders,
  request: {
    credential: Record<string, string>;
    body: string;
    stream: boolean;
    signal: AbortSignal;
    accounting?: Accounting | undefined;
  },
) => {
  const { credential, body, signal } = request;
  try {
    const target = planProviders[provider];
    const response = await createHttpClient(target.origin)(target.path, {
      method: 'POST',
      signal,
      timeoutMs: null,
      body,
      maxRequestBytes: Buffer.byteLength(body),
      headers: { 'content-type': 'application/json', ...credential },
    });
    return await streamResponse(response, {
      stream: request.stream,
      signal,
      accounting: request.accounting,
      planAuth: true,
    });
  } catch (error) {
    throw classifiedFailure(error, signal);
  }
};
