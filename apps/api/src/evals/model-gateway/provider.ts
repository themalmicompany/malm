import { createHttpClient } from '@malm/http-client';
import { Readable } from 'node:stream';
import type { z } from 'zod';
import type { modelProviderConfigSchema } from '@malm/eval-contracts';
import { modelChunkSchema, providerErrorSchema } from './gateway.schema.ts';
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

/**
 * Anthropic answers an empty account with 400 "Your credit balance is too low",
 * a 400 at an organization or workspace spend limit, and a 429 without
 * `retry-after` at the tier spend cap. OpenAI uses the billing codes above,
 * and DeepSeek 402 "Insufficient Balance". A 429 with `retry-after`, 503 or
 * 529 is transient and stays retryable.
 */
const creditMessage = (
  status: number,
  text: string,
  route: { provider: string; providerKey: string },
  headers: Record<string, unknown>,
): string | undefined => {
  let message = '';
  let type = '';
  let code = '';
  try {
    const { error } = providerErrorSchema.parse(JSON.parse(text));
    message = error.message ?? '';
    type = error.type ?? '';
    code = error.code ?? '';
  } catch {
    // Not a provider error document: only a bare 402 can still be credit.
  }
  const exhausted =
    status === 402 ||
    openAiBillingCodes.has(type) ||
    openAiBillingCodes.has(code) ||
    (status === 400 && /credit balance is too low|spend limit|usage limits/iu.test(message)) ||
    (route.provider === 'anthropic' &&
      status === 429 &&
      headers['retry-after'] === undefined &&
      /spend limit|usage limits/iu.test(message));
  if (!exhausted) {
    return undefined;
  }
  // Provider text is untrusted: drop control characters, redact our key, cap the size.
  const clean = message
    .replaceAll(route.providerKey, '[redacted]')
    .replace(/\p{Cc}/gu, ' ')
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

/** Validate and wrap one upstream response as the gateway's own response stream. */
const streamResponse = async (
  response: ProviderResponse,
  request: { stream: boolean },
  signal: AbortSignal,
  accounting?: Accounting,
  /** Plan calls map a few upstream refusals to actionable stable codes. */
  planAuth = false,
  /** The operator route, so an echoed key never reaches an error message. */
  route?: { provider: string; providerKey: string },
) => {
  const contentType = forwardedType(response, request.stream);
  if (!contentType) {
    if (!planAuth && route?.providerKey && response.status !== 200) {
      const status = response.status;
      if (status === 401 || status === 403) {
        response.body.destroy();
        const variable = providerKeyVariables[route.provider] ?? 'the provider API key variable';
        // Never copy the upstream message: OpenAI echoes a masked part of the key.
        throw new ModelError(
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
      }
      const credit = creditMessage(
        status,
        await readErrorBody(response.body),
        route,
        response.headers,
      );
      if (credit) {
        throw new ModelError('MODEL_PROVIDER_CREDIT_EXHAUSTED', {
          provider: { status, message: credit },
        });
      }
    }
    response.body.destroy();
    // Never copy the upstream body into the error: it can echo the caller's credential.
    const code =
      planAuth && response.status === 401
        ? 'PLAN_AUTH_REJECTED'
        : planAuth && response.status === 429
          ? 'PLAN_RATE_LIMITED'
          : 'MODEL_UNAVAILABLE';
    throw new ModelError(code);
  }
  const upstream = response.body;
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
  return { status: response.status, contentType, body: output };
};

export const forwardProvider = async (
  config: z.infer<typeof modelProviderConfigSchema>,
  body: string,
  request: { stream: boolean; version?: string; beta?: string },
  signal: AbortSignal,
  accounting?: Accounting,
) => {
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
    return await streamResponse(response, request, signal, accounting, false, config);
  } catch (error) {
    if (error instanceof ModelError) {
      throw error;
    }
    throw modelFailure(signal);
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
  credential: Record<string, string>,
  body: string,
  request: { stream: boolean; accounting?: Accounting },
  signal: AbortSignal,
) => {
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
    return await streamResponse(response, request, signal, request.accounting, true);
  } catch (error) {
    if (error instanceof ModelError) {
      throw error;
    }
    throw modelFailure(signal);
  }
};
