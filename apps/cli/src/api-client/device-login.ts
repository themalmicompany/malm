import { setTimeout as sleep } from 'node:timers/promises';
import type { z } from 'zod';
import { createHttpClient, readHttpBody } from '@malm/http-client';
import { CliError, type CliErrorCode } from '../errors.ts';
import { cliVersionHeaders } from './client.ts';
import {
  builtInDeviceCodeSchema,
  builtInTokenPairSchema,
  deviceErrorSchema,
} from './device-login.schema.ts';

const loginError = (code: CliErrorCode, message: string) =>
  new CliError({
    code,
    message,
    hint: 'Check the selected Malm API and run malm login again.',
  });

const BUILT_IN_CLIENT_ID = 'malm-cli';
/** `slow_down` widens the poll interval by five seconds, as RFC 8628 requires. */
const SLOW_DOWN_MILLISECONDS = 5000;

/** A saved built-in login: the pair the device grant issued and when it stops working. */
type DeviceTokens = {
  access_token: string;
  refresh_token: string;
  access_expires_at: string;
};

/** The saved form of a pair the device grant just issued or refreshed. */
const toDeviceTokens = (pair: z.infer<typeof builtInTokenPairSchema>): DeviceTokens => ({
  access_token: pair.access_token,
  refresh_token: pair.refresh_token,
  access_expires_at: new Date(Date.now() + pair.expires_in * 1000).toISOString(),
});

const loginCodeExpired = () =>
  new CliError({
    code: 'DEVICE_CODE_EXPIRED',
    message: 'The login code expired. Run malm login again.',
    hint: 'Start a new sign-in to get a fresh code.',
  });

const loginCancelled = () =>
  new CliError({
    code: 'LOGIN_CANCELLED',
    message: 'Login was cancelled.',
    hint: 'Run malm login again when you are ready.',
    exitCode: 130,
  });

/**
 * Signs in through the server's built-in device grant. Returns `undefined` when the
 * API answers 404, which means built-in auth is not configured for it; every other
 * failure is reported rather than silently falling back to another flow.
 */
export const builtInDeviceLogin = async (
  apiOrigin: string,
  showCode: (url: string, code: string) => void,
  signal?: AbortSignal,
): Promise<DeviceTokens | undefined> => {
  const client = createHttpClient(apiOrigin);
  const post = async (path: string, body: Record<string, string>, abort?: AbortSignal) => {
    const response = await client(path, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...cliVersionHeaders() },
      timeoutMs: 10000,
      ...(abort ? { signal: abort } : {}),
    });
    const text = (await readHttpBody(response.body, 65536)).toString('utf8');
    let parsed: unknown;
    try {
      parsed = text.length === 0 ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    return { status: response.status, body: parsed };
  };
  try {
    const start = await post('/api/auth/device/code', { client_id: BUILT_IN_CLIENT_ID }, signal);
    // Only a 404 means "no built-in auth here"; the body need not be ours, so decide
    // before parsing and never let a gateway page hide that answer.
    if (start.status === 404) {
      return undefined;
    }
    if (start.status !== 200) {
      throw loginError(
        'DEVICE_LOGIN_UNAVAILABLE',
        `This API did not start the built-in device login (HTTP ${String(start.status)}).`,
      );
    }
    if (start.body === undefined) {
      throw loginError(
        'DEVICE_LOGIN_UNAVAILABLE',
        'The API answered the device login with an unreadable response.',
      );
    }
    const code = builtInDeviceCodeSchema.parse(start.body);
    showCode(code.verification_uri, code.user_code);
    const deadline = Date.now() + code.expires_in * 1000;
    let interval = code.interval * 1000;
    for (;;) {
      await sleep(interval, undefined, signal === undefined ? {} : { signal });
      if (Date.now() >= deadline) {
        throw loginCodeExpired();
      }
      const polled = await post(
        '/api/auth/cli/token',
        { device_code: code.device_code, client_id: BUILT_IN_CLIENT_ID },
        signal,
      );
      if (polled.status === 200) {
        return toDeviceTokens(builtInTokenPairSchema.parse(polled.body));
      }
      const decoded = deviceErrorSchema.safeParse(polled.body);
      if (!decoded.success) {
        // A throttled or failed poll is not a verdict on the code; say what happened.
        throw loginError(
          'DEVICE_LOGIN_UNAVAILABLE',
          `The API answered the device login poll with HTTP ${String(polled.status)}.`,
        );
      }
      const { error } = decoded.data;
      if (error === 'authorization_pending') {
        continue;
      }
      if (error === 'slow_down') {
        interval += SLOW_DOWN_MILLISECONDS;
        continue;
      }
      if (error === 'expired_token') {
        throw loginCodeExpired();
      }
      if (error === 'access_denied') {
        throw new CliError({
          code: 'DEVICE_LOGIN_DENIED',
          message: 'Login was denied.',
          hint: 'Run malm login again and approve the code in the browser.',
        });
      }
      throw loginError(
        'DEVICE_LOGIN_REJECTED',
        'The API refused this device code. Run malm login again.',
      );
    }
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    if (signal?.aborted) {
      throw loginCancelled();
    }
    throw loginError('DEVICE_LOGIN_UNAVAILABLE', 'Could not complete the device login.');
  }
};

/**
 * Spends the refresh token once. A rotated family revokes every token on reuse, so
 * the caller must never retry: `invalid_grant` means signing in again. A transient
 * or unreadable failure keeps its own code so a retry does not destroy the sign-in.
 */
export const refreshDeviceTokens = async (
  apiOrigin: string,
  refreshToken: string,
): Promise<DeviceTokens> => {
  try {
    const response = await createHttpClient(apiOrigin)('/api/auth/cli/token/refresh', {
      method: 'POST',
      body: JSON.stringify({ refresh_token: refreshToken }),
      headers: { 'Content-Type': 'application/json', ...cliVersionHeaders() },
      // Generous and never cancelled by the command: a lost answer after rotation spends the family.
      timeoutMs: 30000,
    });
    const text = (await readHttpBody(response.body, 65536)).toString('utf8');
    if (response.status !== 200) {
      let refused: unknown;
      try {
        refused = JSON.parse(text);
      } catch {
        refused = undefined;
      }
      const decoded = deviceErrorSchema.safeParse(refused);
      if (decoded.success && decoded.data.error === 'invalid_grant') {
        throw new CliError({
          code: 'LOGIN_REFRESH_REJECTED',
          message: 'The saved sign-in can no longer be refreshed.',
          hint: 'Run malm login again.',
        });
      }
      throw new CliError({
        code: 'LOGIN_REFRESH_UNAVAILABLE',
        message: 'Could not refresh the saved sign-in.',
        hint: 'Check the selected Malm API and retry the command.',
        retryable: true,
        details: { status: response.status },
      });
    }
    return toDeviceTokens(builtInTokenPairSchema.parse(JSON.parse(text)));
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw new CliError({
      code: 'LOGIN_REFRESH_UNAVAILABLE',
      message: 'Could not refresh the saved sign-in.',
      hint: 'Check the selected Malm API and retry the command. If it then says the sign-in can no longer be refreshed, run malm login again.',
      retryable: true,
    });
  }
};

/** Ends the saved login's token family. Best effort: an unreachable API is not fatal. */
export const revokeDeviceTokens = async (
  apiOrigin: string,
  refreshToken: string,
): Promise<boolean> => {
  try {
    const response = await createHttpClient(apiOrigin)('/api/auth/cli/logout', {
      method: 'POST',
      body: JSON.stringify({ refresh_token: refreshToken }),
      headers: { 'Content-Type': 'application/json', ...cliVersionHeaders() },
      timeoutMs: 10000,
    });
    await readHttpBody(response.body, 65536);
    return response.status === 200;
  } catch {
    return false;
  }
};
