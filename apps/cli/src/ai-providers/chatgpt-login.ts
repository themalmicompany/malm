import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { CliError } from '../errors.ts';
import { accessClaimsSchema, backendModelsSchema, hostAuthSchema } from './chatgpt-login.schema.ts';

/** A plan run needs this much access-token lifetime left; Codex refreshes only in its last 5 minutes. */
export const chatgptLoginMinimumLifetimeMs = 12 * 60 * 60 * 1000;

/** The pinned Codex's ChatGPT backend; plan traffic and the model list both come from it. */
const chatgptBackend = 'https://chatgpt.com/backend-api/codex';

export type ChatgptLogin = { accessToken: string; accountId: string; planType: string | undefined };

const loginHint = 'Run codex login and sign in with ChatGPT, then run the same command again.';

const loginMissing = (message: string) =>
  new CliError({ code: 'CHATGPT_PLAN_LOGIN_MISSING', message, hint: loginHint });

const codexHome = (): string => process.env['CODEX_HOME'] ?? join(homedir(), '.codex');

const decodeClaims = (token: string) => {
  try {
    return accessClaimsSchema.parse(
      parseJson(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')),
    );
  } catch {
    return undefined;
  }
};

/**
 * The host's Codex ChatGPT login, when its access token outlives a plan run.
 * The CLI never refreshes it: Codex rotates the refresh token on refresh, so
 * only the host `codex` may do that.
 */
export const readChatgptLogin = async (now = Date.now()): Promise<ChatgptLogin> => {
  const path = join(codexHome(), 'auth.json');
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw loginMissing(`No Codex login was found at ${path}.`);
  }
  const parsed = hostAuthSchema.safeParse(
    (() => {
      try {
        return parseJson(text);
      } catch {
        return null;
      }
    })(),
  );
  if (!parsed.success) {
    throw loginMissing(`The Codex login at ${path} is not a ChatGPT login.`);
  }
  const { access_token: accessToken, account_id: accountId } = parsed.data.tokens;
  const claims = decodeClaims(accessToken);
  if (!claims) {
    throw loginMissing(`The Codex login at ${path} has an access token this CLI cannot read.`);
  }
  if (claims.exp * 1000 - now < chatgptLoginMinimumLifetimeMs) {
    throw new CliError({
      code: 'CHATGPT_PLAN_LOGIN_STALE',
      message:
        'The ChatGPT login on this machine expires within 12 hours, too soon for a plan run.',
      hint: loginHint,
      details: { expires_at: new Date(claims.exp * 1000).toISOString() },
    });
  }
  return {
    accessToken,
    accountId,
    planType: claims['https://api.openai.com/auth']?.chatgpt_plan_type,
  };
};

/**
 * The `auth.json` a plan trial's Codex reads: the access token and account id
 * only. The refresh token is empty, which the pinned Codex accepts, so a trial
 * cannot refresh or rotate the host login. The id token is unsigned and carries
 * only the account claims Codex reads from it; Codex refuses an empty signature part.
 */
export const chatgptPlanAuthJson = (login: ChatgptLogin): string => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const idToken = `${encode({ alg: 'none', typ: 'JWT' })}.${encode({
    'https://api.openai.com/auth': {
      chatgpt_account_id: login.accountId,
      ...(login.planType ? { chatgpt_plan_type: login.planType } : {}),
    },
  })}.unsigned`;
  return JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: idToken,
      access_token: login.accessToken,
      refresh_token: '',
      account_id: login.accountId,
    },
    last_refresh: new Date().toISOString(),
  });
};

/** The models the ChatGPT account lists for Codex; a plan run may use only these. */
export const fetchChatgptPlanModels = async (
  login: ChatgptLogin,
  codexVersion: string,
): Promise<string[]> => {
  const failed = (message: string) =>
    new CliError({
      code: 'CHATGPT_PLAN_MODELS_FAILED',
      message,
      hint: 'Check the network connection and that codex login status shows a ChatGPT login, then run the same command again.',
    });
  let response: Response;
  try {
    response = await fetch(
      `${chatgptBackend}/models?client_version=${encodeURIComponent(codexVersion)}`,
      {
        headers: {
          authorization: `Bearer ${login.accessToken}`,
          'chatgpt-account-id': login.accountId,
        },
        signal: AbortSignal.timeout(30_000),
      },
    );
  } catch {
    throw failed('The ChatGPT backend could not be reached to list the plan models.');
  }
  if (!response.ok) {
    // Never copy the body: it may echo the credential.
    throw failed(
      `The ChatGPT backend refused the plan model list (HTTP ${String(response.status)}).`,
    );
  }
  const parsed = backendModelsSchema.safeParse(await response.json().catch(() => null));
  const models = parsed.success
    ? parsed.data.models.filter((model) => model.visibility === 'list').map((model) => model.slug)
    : [];
  if (models.length === 0) {
    throw failed('The ChatGPT backend listed no Codex models for this account.');
  }
  return models;
};
