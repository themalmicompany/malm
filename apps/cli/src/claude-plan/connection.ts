import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { lstat, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { malmHome } from '../home.ts';
import { CliError } from '../errors.ts';
import { parseJson } from '@malm/contracts';
import { errorCode } from '@malm/os-compat';
import type { ClaudeAuthStatus, ClaudePlanLogout } from './claude-plan.schema.ts';
import {
  claudeAuthStatusSchema,
  claudePlanDisconnectResultSchema,
  claudePlanStatusResultSchema,
} from './claude-plan.schema.ts';

// Any of these would make Claude Code bill an API key or another provider instead of the plan.
const STRIPPED_ENV: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
]);
const PLAN_AUTH_METHOD = 'claude.ai';

export const claudePlanConfigDir = (profile: string) =>
  join(malmHome(), 'agents', 'claude', profile);

export const claudePlanContainerTokenPath = (profile: string) =>
  join(claudePlanConfigDir(profile), 'oauth-token');

const nextAction = (argv: string[]) => ({ argv, cwd: process.cwd() });

const claudeMissingError = () =>
  new CliError({
    code: 'CLAUDE_PLAN_CLI_MISSING',
    message: 'The Claude Code CLI is not installed or is not available on PATH.',
    hint: 'Install Claude Code with npm install --global @anthropic-ai/claude-code, then retry malm plan connect claude --container-token.',
    details: { install: 'npm install --global @anthropic-ai/claude-code' },
  });

const claudeSpawnError = () =>
  new CliError({
    code: 'CLAUDE_PLAN_CLI_FAILED',
    message: 'The Claude Code CLI could not be started.',
    hint: 'Check that claude runs on this host, then retry malm plan connect claude --container-token.',
    details: { reason: 'spawn_failed' },
  });

const claudeEnv = (configDir: string) => {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !STRIPPED_ENV.has(name)),
  );
  env['CLAUDE_CONFIG_DIR'] = configDir;
  return env;
};

const waitForExit = (child: ChildProcess) =>
  new Promise<number | null>((resolveExit, rejectExit) => {
    child.on('error', rejectExit);
    child.on('close', (code) => {
      resolveExit(code);
    });
  });

// Only spawn failures reach here: waitForExit rejects solely from the child's 'error' event.
const mapSpawnError = (error: Error): never => {
  throw errorCode(error) === 'ENOENT' ? claudeMissingError() : claudeSpawnError();
};

const runClaude = async (args: string[], configDir: string) => {
  const child = spawn('claude', args, {
    env: claudeEnv(configDir),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.resume();
  const code = await waitForExit(child).catch(mapSpawnError);
  return { code, stdout };
};

/** Run `claude setup-token` on the user's terminal; its screen and token never pass through Malm. */
export const runClaudeSetupToken = async () => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !STRIPPED_ENV.has(name)),
  );
  const child = spawn('claude', ['setup-token'], { env, stdio: 'inherit' });
  const code = await waitForExit(child).catch(mapSpawnError);
  if (code !== 0) {
    throw new CliError({
      code: 'CLAUDE_PLAN_SETUP_FAILED',
      message: 'claude setup-token did not finish successfully, so no token was saved.',
      hint: 'Run malm plan connect claude --container-token again and approve the sign-in in the browser.',
    });
  }
};

const pathExists = async (path: string) => (await stat(path).catch(() => undefined)) !== undefined;

const claudeVersion = async (configDir: string): Promise<string | null> => {
  const { stdout } = await runClaude(['--version'], configDir);
  return stdout.match(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/u)?.[0] ?? null;
};

const readAuthStatus = async (configDir: string): Promise<ClaudeAuthStatus | undefined> => {
  const { code, stdout } = await runClaude(['auth', 'status', '--json'], configDir);
  if (code !== 0) {
    return undefined;
  }
  let value: unknown;
  try {
    value = parseJson(stdout);
  } catch {
    return undefined;
  }
  const parsed = claudeAuthStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

const logout = async (configDir: string): Promise<ClaudePlanLogout> => {
  try {
    const { code } = await runClaude(['auth', 'logout'], configDir);
    return code === 0 ? 'completed' : 'failed';
  } catch (error) {
    if (error instanceof CliError && error.code === 'CLAUDE_PLAN_CLI_MISSING') {
      return 'unavailable';
    }
    throw error;
  }
};

export const statusClaudePlan = async (profile: string) => {
  const configDir = claudePlanConfigDir(profile);
  const connectAction = nextAction([
    'malm',
    'plan',
    'connect',
    'claude',
    '--container-token',
    '--profile',
    profile,
  ]);
  // A status read must work without Claude Code; only the optional details need it.
  const optional = async <T>(read: () => Promise<T>): Promise<T | undefined> =>
    read().catch((error: unknown) => {
      if (error instanceof CliError && error.code === 'CLAUDE_PLAN_CLI_MISSING') {
        return undefined;
      }
      throw error;
    });
  const version = (await optional(() => claudeVersion(configDir))) ?? null;
  const containerTokenPresent =
    (await lstat(claudePlanContainerTokenPath(profile)).catch(() => undefined))?.isFile() ===
      true && (await stat(claudePlanContainerTokenPath(profile))).size > 0;
  // Asking Claude Code about a missing profile would create its directory, so skip it.
  const status = (await pathExists(configDir))
    ? await optional(() => readAuthStatus(configDir))
    : undefined;
  const common = {
    profile,
    claude_version: version,
    auth_method: status?.loggedIn === true ? status.authMethod : null,
    subscription_type: status?.loggedIn === true ? (status.subscriptionType ?? null) : null,
    container_token_present: containerTokenPresent,
  };
  // The saved container token is the credential trial pods use.
  if (containerTokenPresent) {
    return claudePlanStatusResultSchema.parse({ ...common, state: 'connected', next_action: null });
  }
  if (status?.loggedIn !== true) {
    return claudePlanStatusResultSchema.parse({
      ...common,
      state: 'not_connected',
      next_action: connectAction,
    });
  }
  if (status.authMethod !== PLAN_AUTH_METHOD) {
    return claudePlanStatusResultSchema.parse({
      ...common,
      state: 'wrong_auth_method',
      next_action: nextAction([
        'malm',
        'plan',
        'disconnect',
        'claude',
        '--profile',
        profile,
        '--yes',
      ]),
    });
  }
  return claudePlanStatusResultSchema.parse({ ...common, state: 'connected', next_action: null });
};

export const disconnectClaudePlan = async (profile: string) => {
  const configDir = claudePlanConfigDir(profile);
  const exists = await pathExists(configDir);
  const result: ClaudePlanLogout = exists ? await logout(configDir) : 'not_required';
  if (exists) {
    await rm(configDir, { recursive: true, force: true });
  }
  return claudePlanDisconnectResultSchema.parse({
    profile,
    state: 'not_connected',
    logout: result,
    directory_removed: exists,
  });
};
