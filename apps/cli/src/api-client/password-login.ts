import { createHttpClient, readHttpBody } from '@malm/http-client';
import { CliError } from '../errors.ts';
import { cliVersionHeaders } from './client.ts';
import type { DeviceLogin } from './account-login.ts';
import { builtInDeviceLogin } from './device-login.ts';

type PasswordLogin = { email: string; password: string; organizationId: string };

const refused = (message: string) =>
  new CliError({
    code: 'DEVICE_LOGIN_REJECTED',
    message,
    hint: 'Run malm login to sign in.',
  });

/** POSTs JSON the way the browser pages do: same origin, the signed-in cookie when there is one. */
const postJson = async (
  origin: string,
  request: { path: string; body: Record<string, string>; cookie?: string },
) => {
  const { path, body, cookie } = request;
  const response = await createHttpClient(origin)(path, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      ...(cookie ? { Cookie: cookie } : {}),
      ...cliVersionHeaders(),
    },
    timeoutMs: 10000,
  });
  await readHttpBody(response.body, 65536);
  return response;
};

const sessionCookie = (response: Awaited<ReturnType<typeof postJson>>) =>
  (response.headers['set-cookie'] ?? []).map((cookie) => cookie.split(';')[0]).join('; ');

/**
 * Signs in with the built-in email and password, approves the CLI's own device code
 * with that session and collects the token pair, so the saved sign-in is the one
 * `malm login` saves.
 */
export const passwordLogin = async (
  origin: string,
  { email, password, organizationId }: PasswordLogin,
): Promise<DeviceLogin['device']> => {
  const signedIn = await postJson(origin, {
    path: '/api/auth/sign-in/email',
    body: { email, password },
  });
  const cookie = sessionCookie(signedIn);
  if (signedIn.status !== 200 || !cookie) {
    throw refused(`The API refused the generated admin sign-in (HTTP ${String(signedIn.status)}).`);
  }
  const abort = new AbortController();
  let failure: unknown;
  const device = await builtInDeviceLogin(
    origin,
    (_url, userCode) => {
      postJson(origin, {
        path: '/api/auth/cli/device/approve',
        body: { userCode, organizationId },
        cookie,
      })
        .then((approved) => {
          if (approved.status !== 200) {
            throw refused(
              `The API refused the sign-in approval (HTTP ${String(approved.status)}).`,
            );
          }
        })
        .catch((error: unknown) => {
          failure = error;
          abort.abort();
        });
    },
    abort.signal,
  ).catch((error: unknown) => {
    throw failure ?? error;
  });
  if (device === undefined) {
    throw refused('This API does not offer built-in login.');
  }
  return device;
};
