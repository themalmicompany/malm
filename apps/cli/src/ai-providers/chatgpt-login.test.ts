import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { chatgptPlanAuthJson, fetchChatgptPlanModels, readChatgptLogin } from './chatgpt-login.ts';

const anyString: unknown = expect.any(String);
const anySignal: unknown = expect.any(AbortSignal);
const refreshSentinel = 'fake-refresh-token-sentinel';
const idSentinel = 'fake-id-token-email-sentinel';
const now = Date.parse('2026-12-11T00:00:00Z');
const jwt = (claims: object) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
const accessToken = (hoursLeft: number) =>
  jwt({
    exp: Math.floor(now / 1000) + hoursLeft * 3600,
    'https://api.openai.com/auth': { chatgpt_account_id: 'account-1', chatgpt_plan_type: 'plus' },
  });

let home: string;

const writeLogin = (auth: object) => writeFile(join(home, 'auth.json'), JSON.stringify(auth));
const hostLogin = (hoursLeft: number) => ({
  auth_mode: 'chatgpt',
  OPENAI_API_KEY: null,
  tokens: {
    id_token: jwt({ email: idSentinel }),
    access_token: accessToken(hoursLeft),
    refresh_token: refreshSentinel,
    account_id: 'account-1',
  },
  last_refresh: '2026-12-01T00:00:00Z',
});

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'malm-codex-home-'));
  vi.stubEnv('CODEX_HOME', home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

test('a trial auth.json carries the access token and account only, never the refresh or id token', async () => {
  await writeLogin(hostLogin(240));
  const login = await readChatgptLogin(now);
  expect(login).toStrictEqual({
    accessToken: accessToken(240),
    accountId: 'account-1',
    planType: 'plus',
  });
  const text = chatgptPlanAuthJson(login);
  expect(text).not.toContain(refreshSentinel);
  expect(text).not.toContain(idSentinel);
  expect(parseJson(text)).toStrictEqual({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: anyString,
      access_token: accessToken(240),
      refresh_token: '',
      account_id: 'account-1',
    },
    last_refresh: anyString,
  });
  const [header, claims, signature] = (/"id_token":"([^"]*)"/u.exec(text)?.[1] ?? '').split('.');
  expect(JSON.parse(Buffer.from(claims ?? '', 'base64url').toString())).toStrictEqual({
    'https://api.openai.com/auth': { chatgpt_account_id: 'account-1', chatgpt_plan_type: 'plus' },
  });
  expect([JSON.parse(Buffer.from(header ?? '', 'base64url').toString()), signature]).toStrictEqual([
    { alg: 'none', typ: 'JWT' },
    'unsigned',
  ]);
});

test('a login that expires within 12 hours is refused before anything is sent', async () => {
  await writeLogin(hostLogin(11));
  expect(await failure(readChatgptLogin(now))).toMatchObject({
    code: 'CHATGPT_PLAN_LOGIN_STALE',
    hint: 'Run codex login and sign in with ChatGPT, then run the same command again.',
  });
});

test('a missing or API-key Codex login is refused with its code', async () => {
  expect(await failure(readChatgptLogin(now))).toMatchObject({
    code: 'CHATGPT_PLAN_LOGIN_MISSING',
  });
  await writeLogin({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-fake' });
  const refusal = await failure(readChatgptLogin(now));
  expect(refusal).toMatchObject({ code: 'CHATGPT_PLAN_LOGIN_MISSING' });
  expect(JSON.stringify(refusal)).not.toContain('sk-fake');
});

test('the served models are the ones the account lists for Codex', async () => {
  const fetch = vi.fn(() =>
    Promise.resolve(
      Response.json({
        models: [
          { slug: 'gpt-6-luna', visibility: 'list' },
          { slug: 'codex-auto-review', visibility: 'hide' },
          { slug: 'gpt-5.6-luna', visibility: 'list' },
        ],
      }),
    ),
  );
  vi.stubGlobal('fetch', fetch);
  const login = { accessToken: 'fake-access', accountId: 'account-1', planType: undefined };
  expect(await fetchChatgptPlanModels(login, '0.164.0')).toStrictEqual([
    'gpt-6-luna',
    'gpt-5.6-luna',
  ]);
  expect(fetch.mock.calls).toStrictEqual([
    [
      'https://chatgpt.com/backend-api/codex/models?client_version=0.164.0',
      {
        headers: { authorization: 'Bearer fake-access', 'chatgpt-account-id': 'account-1' },
        signal: anySignal,
      },
    ],
  ]);
  fetch.mockResolvedValueOnce(new Response('echo fake-access', { status: 401 }));
  const refusal = await failure(fetchChatgptPlanModels(login, '0.164.0'));
  expect(refusal).toMatchObject({ code: 'CHATGPT_PLAN_MODELS_FAILED' });
  expect(JSON.stringify(refusal)).not.toContain('fake-access');
});
