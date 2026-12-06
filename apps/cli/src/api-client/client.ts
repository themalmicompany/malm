import { CliError, type CliErrorCode } from '../errors.ts';
import { ZodError, type z } from 'zod';
import { createHttpClient, readHttpBody } from '@malm/http-client';
import {
  accountIdentitySchema,
  apiErrorResponseSchema,
  cliVersionUnsupportedCode,
  traceparentSchema,
} from '@malm/contracts';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { JsonValue } from '@malm/contracts';
import { apiKeySchema } from './account.schema.ts';

declare const MALM_CLI_VERSION: string | undefined;

/** Injected at build time; source and tests may omit it, so never send a placeholder. */
export const cliVersionHeaders = (): Record<string, string> => {
  const version = typeof MALM_CLI_VERSION === 'undefined' ? undefined : MALM_CLI_VERSION;
  return version === undefined ? {} : { 'malm-cli-version': version };
};

export const credentialHeaders = (key: string) =>
  key.startsWith('oauth:')
    ? { Authorization: `Bearer ${key.slice(6)}`, 'Malm-Credential-Type': 'oauth' }
    : { Authorization: `Bearer ${key}` };

/** Device sign-ins register how to replace a spent access token, keyed by the key loadAccount returned. */
const keyRefreshers = new Map<string, (spent: string, signal?: AbortSignal) => Promise<string>>();
const replacedKeys = new Map<string, string>();
const pendingRefreshes = new Map<string, Promise<string>>();
export const registerKeyRefresh = (
  key: string,
  refresh: (spent: string, signal?: AbortSignal) => Promise<string>,
) => {
  keyRefreshers.set(key, refresh);
};
/** The access key to send now for a key loadAccount returned, after any refresh. */
export const currentApiKey = (key: string) => replacedKeys.get(key) ?? key;

export const apiClientError = (code: CliErrorCode, message: string): CliError =>
  new CliError({ code, message, hint: 'Check the selected API origin, profile and organization.' });

export const apiOrigin = (value: string | undefined, allowLoopback: boolean): string => {
  try {
    if (!value) {
      throw new Error();
    }
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      (url.protocol !== 'https:' && !(allowLoopback && loopback && url.protocol === 'http:'))
    ) {
      throw new Error();
    }
    return url.origin;
  } catch {
    throw apiClientError(
      'ORIGIN_INVALID',
      'Select an HTTPS API origin without a path or credentials.',
    );
  }
};

export class ApiHttpError extends CliError {
  constructor(
    readonly status: number,
    readonly retryAfter?: string,
    readonly response?: z.infer<typeof apiErrorResponseSchema>['error'],
  ) {
    super(
      {
        code: response?.code ?? 'API_RESPONSE_REJECTED',
        message:
          response?.message ?? 'The API rejected the request without a valid error response.',
        hint:
          response?.hint ??
          'Check the API origin and current operation state before retrying a write.',
        retryable: response?.retryable ?? false,
        details: {
          ...response?.details,
          status,
          ...(response ? { request_id: response.request_id } : {}),
        },
      },
      'external',
    );
  }
}

/** Preserve only validated, bounded API error fields; never expose arbitrary response bytes. */
export const rejectedApiResponse = async (
  status: number,
  retryAfter: string | undefined,
  body: Readable,
) => {
  try {
    const bytes = await readHttpBody(body, 65536);
    const parsed = apiErrorResponseSchema.safeParse(JSON.parse(bytes.toString('utf8')));
    return new ApiHttpError(status, retryAfter, parsed.success ? parsed.data.error : undefined);
  } catch {
    return new ApiHttpError(status, retryAfter);
  }
};

export const retryApiRead = async <T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
  for (let retries = 0; ; retries++) {
    signal?.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (
        !(error instanceof ApiHttpError) ||
        (error.status !== 429 && !(error.status === 503 && error.response?.retryable)) ||
        retries === 3
      ) {
        throw error;
      }
      const seconds =
        error.retryAfter === undefined ? (error.status === 503 ? 5 : 1) : Number(error.retryAfter);
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 5) {
        throw error;
      }
      await delay(Math.max(250, seconds * 1000), undefined, { signal });
    }
  }
};

export const readApiJson = async <T extends z.ZodType>(
  origin: string,
  key: string,
  path: string,
  schema: T,
  maxBytes = 65536,
  signal?: AbortSignal,
  headers?: Record<string, string>,
): Promise<z.infer<T>> =>
  requestApiJson(origin, key, path, schema, {
    maxBytes,
    ...(signal ? { signal } : {}),
    ...(headers ? { headers } : {}),
  });

export const requestApiJson = async <T extends z.ZodType>(
  origin: string,
  key: string,
  path: string,
  schema: T,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    json?: JsonValue;
    stream?: Readable;
    bytes?: number;
    maxBytes?: number;
    statuses?: number[];
    timeoutMs?: number | null;
    signal?: AbortSignal;
    headers?: Record<string, string>;
  } = {},
): Promise<z.infer<T>> => {
  if (!apiKeySchema.safeParse(key).success) {
    throw apiClientError('KEY_INVALID', 'The organization API key is invalid.');
  }
  const url = new URL(path, origin);
  if (
    url.origin !== origin ||
    !path.startsWith('/v1/') ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw apiClientError('REQUEST_INVALID', 'The API request path is invalid.');
  }
  const body = options.json === undefined ? undefined : JSON.stringify(options.json);
  if (
    (body && options.stream) ||
    (options.stream && (!Number.isSafeInteger(options.bytes) || (options.bytes ?? -1) < 0))
  ) {
    throw apiClientError(
      'REQUEST_INVALID',
      'API request has conflicting bodies or an invalid stream length.',
    );
  }
  let active = currentApiKey(key);
  const read = async () => {
    try {
      const trace = traceparentSchema.optional().safeParse(process.env['MALM_TRACEPARENT']);
      if (!trace.success) {
        throw new CliError({
          code: 'TRACE_CONTEXT_INVALID',
          message: 'MALM_TRACEPARENT is not a valid W3C trace context.',
          hint: 'Use a valid traceparent or unset MALM_TRACEPARENT before retrying.',
        });
      }
      const response = await createHttpClient(origin)(url.pathname + url.search, {
        method: options.method ?? 'GET',
        timeoutMs:
          options.timeoutMs === undefined ? (options.stream ? 60000 : 10000) : options.timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.stream
          ? { body: options.stream, maxRequestBytes: options.bytes ?? 0 }
          : body === undefined
            ? {}
            : { body, maxRequestBytes: Buffer.byteLength(body) }),
        headers: {
          ...(options.headers ?? {}),
          ...cliVersionHeaders(),
          ...credentialHeaders(active),
          Accept: 'application/json',
          ...(trace.data ? { traceparent: trace.data } : {}),
          ...(body === undefined
            ? {}
            : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
          ...(options.stream
            ? { 'Content-Type': 'application/octet-stream', 'Content-Length': options.bytes ?? 0 }
            : {}),
        },
      });
      if (!(options.statuses ?? [200]).includes(response.status)) {
        throw await rejectedApiResponse(
          response.status,
          typeof response.headers['retry-after'] === 'string'
            ? response.headers['retry-after']
            : undefined,
          response.body,
        );
      }
      const bytes = await readHttpBody(response.body, options.maxBytes ?? 65536);
      // A 204 carries no body; parse `undefined` so a no-content schema works.
      if (response.status === 204) {
        return schema.parse(undefined);
      }
      try {
        return schema.parse(JSON.parse(bytes.toString('utf8')));
      } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof ZodError)) {
          throw error;
        }
        throw new CliError({
          code: 'API_RESPONSE_INVALID',
          message: 'The API response does not match this CLI’s required format.',
          hint: 'Ask the operator to check that the CLI, API and worker releases are compatible, or investigate a server response defect. Do not change credentials or create replacement requests to resolve this error.',
          retryable: false,
          details: { origin, path, method: options.method ?? 'GET' },
        });
      }
    } finally {
      options.stream?.destroy();
    }
  };
  const send = () =>
    (options.method ?? 'GET') === 'GET' ? retryApiRead(read, options.signal) : read();
  const refresh = keyRefreshers.get(key);
  if (!refresh || options.stream) {
    return send();
  }
  try {
    return await send();
  } catch (error) {
    // The server refuses a spent CLI token before handling the request, so one retry is safe.
    if (!(
      error instanceof ApiHttpError &&
      error.status === 401 &&
      error.code === 'ORG_CLI_TOKEN_INVALID'
    )) {
      throw error;
    }
    // One refresh per spent key: parallel 401s share it, later ones use its result.
    if (currentApiKey(key) === active) {
      let pending = pendingRefreshes.get(key);
      if (!pending) {
        pending = refresh(active.slice('oauth:'.length), options.signal).finally(() =>
          pendingRefreshes.delete(key),
        );
        pendingRefreshes.set(key, pending);
      }
      replacedKeys.set(key, await pending);
    }
    active = currentApiKey(key);
    return send();
  }
};

export const readIdentity = async (
  origin: string,
  key: string,
  signal?: AbortSignal,
  identityDetails = false,
): Promise<z.infer<typeof accountIdentitySchema>> => {
  try {
    const identity = await readApiJson(
      origin,
      key,
      '/v1/me',
      accountIdentitySchema,
      65536,
      signal,
      identityDetails ? { 'malm-identity-details': '1' } : undefined,
    );
    if (identity.organization.status !== 'active') {
      throw apiClientError('ORGANIZATION_UNAVAILABLE', 'The organization is not active.');
    }
    return identity;
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw apiClientError('IDENTITY_UNAVAILABLE', 'Could not verify the API account securely.');
  }
};

/** A CLI too old for the API must surface the server's install hint, never a resume hint. */
export const unsupportedCliVersion = (error: unknown): error is ApiHttpError =>
  error instanceof ApiHttpError && error.code === cliVersionUnsupportedCode;
