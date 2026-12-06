import { createServer } from 'node:http';
import { afterEach, expect, test, vi } from 'vitest';
import { builtInDeviceLogin, refreshDeviceTokens, revokeDeviceTokens } from './device-login.ts';
import { builtInDeviceCodeSchema } from './device-login.schema.ts';

type Reply = { status: number; body?: unknown };
type Script = { code?: Reply; polls?: Reply[] };

const json = (status: number, body: unknown): Reply => ({ status, body });

const deviceCode = (verification_uri: string) => ({
  device_code: 'device-fixture',
  user_code: 'ABCD-EFGH',
  verification_uri,
  expires_in: 1800,
  interval: 1,
});

const pair: Reply = {
  status: 200,
  body: {
    access_token: 'mcli_at_fixture',
    refresh_token: 'mcli_rt_fixture',
    token_type: 'Bearer',
    expires_in: 3600,
    refresh_expires_in: 2_592_000,
  },
};

/**
 * A built-in auth server on loopback: one `/api/auth/device/code` answer and a
 * scripted sequence of `/api/auth/cli/token` polls. The last poll repeats.
 */
const startServer = async (script: Script) => {
  const polls: number[] = [];
  let origin = '';
  const server = createServer((request, response) => {
    // Drain the request body so the socket can answer.
    request.resume();
    const write = (reply: Reply) => {
      response.statusCode = reply.status;
      if (reply.body === undefined) {
        response.end();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(reply.body));
    };
    if (request.url === '/api/auth/device/code') {
      write(
        script.code ??
          json(200, {
            ...deviceCode(`${origin}/device`),
            verification_uri_complete: `${origin}/device?user_code=ABCD-EFGH`,
          }),
      );
      return;
    }
    if (request.url === '/api/auth/cli/token' || request.url === '/api/auth/cli/token/refresh') {
      polls.push(Date.now());
      const scripted = script.polls ?? [pair];
      write(scripted[Math.min(polls.length - 1, scripted.length - 1)] ?? pair);
      return;
    }
    if (request.url === '/api/auth/cli/logout') {
      write(json(200, { success: true }));
      return;
    }
    write(json(404, { code: 'NOT_FOUND', message: 'Not found.' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('The fixture server did not bind a port.');
  }
  origin = `http://127.0.0.1:${String(address.port)}`;
  return {
    origin,
    polls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      }),
  };
};

const open = new Set<Awaited<ReturnType<typeof startServer>>>();
const deviceServer = async (script: Script) => {
  const server = await startServer(script);
  open.add(server);
  return server;
};
afterEach(async () => {
  await Promise.all([...open].map((server) => server.close()));
  open.clear();
});

test('built-in login shows the server code verbatim and returns the pair', async () => {
  const server = await deviceServer({ polls: [pair] });
  const shown: Array<[string, string]> = [];
  const started = Date.now();
  const tokens = await builtInDeviceLogin(server.origin, (url, code) => {
    shown.push([url, code]);
  });
  expect(shown).toStrictEqual([[`${server.origin}/device`, 'ABCD-EFGH']]);
  expect({
    access: tokens?.access_token,
    refresh: tokens?.refresh_token,
  }).toStrictEqual({ access: 'mcli_at_fixture', refresh: 'mcli_rt_fixture' });
  const expires = Date.parse(tokens?.access_expires_at ?? '');
  expect(expires).toBeGreaterThanOrEqual(started + 3_600_000);
  expect(expires).toBeLessThan(started + 3_660_000);
  expect(server.polls).toHaveLength(1);
});

test.each([
  'https://auth.example.test/device?foo=bar#code',
  'http://127.0.0.1:3100/device',
  'http://localhost:3100/device',
  'http://[::1]:3100/device',
])('the device-code response preserves a permitted verification URI (%s)', (url) => {
  expect(builtInDeviceCodeSchema.parse(deviceCode(url))).toStrictEqual(deviceCode(url));
});

test.each([
  'http://auth.example.test/device',
  'ftp://localhost/device',
  'blob:https://auth.example.test/device',
  'https://user:pass@auth.example.test/device',
  'http://user@localhost/device',
])('built-in login rejects an unsafe verification URI before displaying it (%s)', async (url) => {
  const server = await deviceServer({ code: json(200, deviceCode(url)) });
  const showCode = vi.fn();
  await expect(builtInDeviceLogin(server.origin, showCode)).rejects.toMatchObject({
    code: 'DEVICE_LOGIN_UNAVAILABLE',
    message: 'Could not complete the device login.',
  });
  expect(showCode).not.toHaveBeenCalled();
  expect(server.polls).toStrictEqual([]);
});

test('built-in login keeps polling while the code is pending', async () => {
  const server = await deviceServer({
    polls: [json(400, { error: 'authorization_pending' }), pair],
  });
  const tokens = await builtInDeviceLogin(server.origin, () => undefined);
  expect(tokens?.access_token).toBe('mcli_at_fixture');
  expect(server.polls).toHaveLength(2);
});

test('slow_down widens the poll interval by five seconds', async () => {
  const server = await deviceServer({
    polls: [json(400, { error: 'slow_down' }), pair],
  });
  await builtInDeviceLogin(server.origin, () => undefined);
  expect(server.polls).toHaveLength(2);
  const [first, second] = server.polls;
  expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(5_900);
}, 20_000);

test.each([
  ['expired_token', 'DEVICE_CODE_EXPIRED', 'The login code expired. Run malm login again.'],
  ['access_denied', 'DEVICE_LOGIN_DENIED', 'Login was denied.'],
  [
    'invalid_grant',
    'DEVICE_LOGIN_REJECTED',
    'The API refused this device code. Run malm login again.',
  ],
])('a %s poll answers a stable error', async (error, code, message) => {
  const server = await deviceServer({ polls: [json(400, { error })] });
  await expect(builtInDeviceLogin(server.origin, () => undefined)).rejects.toMatchObject({
    code,
    message,
  });
});

test('a 404 on the device code means the API has no built-in auth', async () => {
  const server = await deviceServer({
    code: json(404, { code: 'NOT_FOUND', message: 'Not found.' }),
  });
  await expect(builtInDeviceLogin(server.origin, () => undefined)).resolves.toBeUndefined();
  expect(server.polls).toHaveLength(0);
});

test('a 404 with no readable body still means the API has no built-in auth', async () => {
  // A gateway or proxy answers 404 with an empty or non-JSON body; only the status
  // means "no built-in auth here", so it must not become a hard error.
  const server = await deviceServer({ code: { status: 404 } });
  await expect(builtInDeviceLogin(server.origin, () => undefined)).resolves.toBeUndefined();
  expect(server.polls).toHaveLength(0);
});

test('any other device-code failure is reported instead of falling back', async () => {
  const server = await deviceServer({ code: json(500, { error: 'server_error' }) });
  await expect(builtInDeviceLogin(server.origin, () => undefined)).rejects.toMatchObject({
    code: 'DEVICE_LOGIN_UNAVAILABLE',
  });
  expect(server.polls).toHaveLength(0);
});

test('an abort stops polling without a token', async () => {
  const server = await deviceServer({
    polls: [json(400, { error: 'authorization_pending' })],
  });
  const controller = new AbortController();
  const running = builtInDeviceLogin(server.origin, () => undefined, controller.signal);
  setTimeout(() => {
    controller.abort();
  }, 200);
  await expect(running).rejects.toMatchObject({ code: 'LOGIN_CANCELLED', exitCode: 130 });
  expect(server.polls).toHaveLength(0);
});

test('a refresh rotates the pair once', async () => {
  const server = await deviceServer({});
  await expect(refreshDeviceTokens(server.origin, 'mcli_rt_fixture')).resolves.toMatchObject({
    access_token: 'mcli_at_fixture',
    refresh_token: 'mcli_rt_fixture',
  });
  expect(server.polls).toHaveLength(1);
});

test('a refused rotation is a stable error that asks for a new login', async () => {
  const server = await deviceServer({
    polls: [json(400, { error: 'invalid_grant', error_description: 'Invalid refresh token' })],
  });
  await expect(refreshDeviceTokens(server.origin, 'mcli_rt_spent')).rejects.toMatchObject({
    code: 'LOGIN_REFRESH_REJECTED',
    hint: 'Run malm login again.',
  });
  expect(server.polls).toHaveLength(1);
});

test('a failed refresh keeps the sign-in and is not retried', async () => {
  const server = await deviceServer({ polls: [json(503, { error: 'server_error' })] });
  await expect(refreshDeviceTokens(server.origin, 'mcli_rt_fixture')).rejects.toMatchObject({
    code: 'LOGIN_REFRESH_UNAVAILABLE',
    retryable: true,
    details: { status: 503 },
  });
  expect(server.polls).toHaveLength(1);
});

test('logout reports an unreachable API instead of failing', async () => {
  await expect(revokeDeviceTokens('http://127.0.0.1:1', 'mcli_rt_fixture')).resolves.toBe(false);
});
