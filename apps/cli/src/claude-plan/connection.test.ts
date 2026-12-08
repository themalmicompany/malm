import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { parseJson } from '@malm/contracts';
import { createCli } from '../cli.ts';
import * as presentation from '../presentation.ts';
import { readClaudeContainerToken } from './container-token.ts';
import type * as ContainerToken from './container-token.ts';

vi.mock('./container-token.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof ContainerToken>();
  return {
    ...actual,
    readClaudeContainerToken: vi.fn(),
  };
});

// Stores a fake session in $CLAUDE_CONFIG_DIR/session; `auth status` reports it with personal fields.
const FAKE_CLAUDE = `#!/bin/sh
if [ -n "$CLAUDE_TEST_LOG" ]; then
  {
    printf 'argv=%s\\n' "$*"
    printf 'config_dir=%s\\n' "\${CLAUDE_CONFIG_DIR:-}"
    printf 'anthropic_api_key=%s\\n' "\${ANTHROPIC_API_KEY-<unset>}"
    printf 'anthropic_auth_token=%s\\n' "\${ANTHROPIC_AUTH_TOKEN-<unset>}"
    printf 'oauth_token=%s\\n' "\${CLAUDE_CODE_OAUTH_TOKEN-<unset>}"
    printf 'base_url=%s\\n' "\${ANTHROPIC_BASE_URL-<unset>}"
  } >> "$CLAUDE_TEST_LOG"
fi
case "$1" in
  --version)
    echo "2.1.331 (Claude Code)"
    ;;
  setup-token)
    exit "\${CLAUDE_TEST_SETUP_EXIT:-0}"
    ;;
  auth)
    case "$2" in
      status)
        if [ -f "$CLAUDE_CONFIG_DIR/session" ]; then
          printf '{"loggedIn":true,"authMethod":"%s","subscriptionType":"max","email":"person@example.com","orgId":"org-secret-id"}\\n' "$(cat "$CLAUDE_CONFIG_DIR/session")"
        else
          printf '{"loggedIn":false,"authMethod":"none"}\\n'
        fi
        ;;
      logout)
        rm -f "$CLAUDE_CONFIG_DIR/session"
        exit "\${CLAUDE_TEST_LOGOUT_EXIT:-0}"
        ;;
    esac
    ;;
esac
exit 0
`;

const personal = ['person@example.com', 'org-secret-id'];

let workspace: string;
let home: string;
let bin: string;
let logPath: string;

const setStdinTty = (value: boolean | undefined) => {
  for (const stream of [process.stdin, process.stdout, process.stderr]) {
    Object.defineProperty(stream, 'isTTY', { value, configurable: true });
  }
};

const configDir = (profile = 'default') => join(home, 'agents', 'claude', profile);

const collectWrite = (chunks: string[]) => (chunk: string | Uint8Array) => {
  chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
  return true;
};

const runCli = async (argv: string[], mode: 'json' | 'human' = 'json') => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(collectWrite(stdout));
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(collectWrite(stderr));
  try {
    const program = createCli('/unused-package-root');
    await program.parseAsync(mode === 'json' ? ['--json', ...argv] : argv, { from: 'user' });
  } catch (error) {
    presentation.printError(error instanceof Error ? error : new Error('non-error failure'), mode);
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.exitCode = undefined;
  }
  return { stdout: stdout.join(''), stderr: stderr.join('') };
};

const connectAction = (profile = 'default') => ({
  argv: ['malm', 'plan', 'connect', 'claude', '--container-token', '--profile', profile],
  cwd: process.cwd(),
  actor: 'user',
});

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'malm-claude-plan-'));
  home = join(workspace, 'home');
  bin = join(workspace, 'bin');
  logPath = join(workspace, 'claude.log');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  await chmod(join(bin, 'claude'), 0o755);
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  vi.stubEnv('MALM_HOME', home);
  vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
  vi.stubEnv('CLAUDE_TEST_LOG', logPath);
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', '');
  setStdinTty(true);
});

afterEach(async () => {
  setStdinTty(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
  await rm(workspace, { recursive: true, force: true });
});

test('status reports not_connected without creating the profile', async () => {
  const result = await runCli(['plan', 'status', 'claude']);
  expect(parseJson(result.stdout)).toStrictEqual({
    schema_version: '2.0.0',
    ok: true,
    data: {
      profile: 'default',
      state: 'not_connected',
      auth_method: null,
      subscription_type: null,
      claude_version: '2.1.331',
      container_token_present: false,
      next_action: connectAction(),
    },
  });
  await expect(stat(configDir())).rejects.toThrow();
});

test('status reports a connected plan without personal fields', async () => {
  await mkdir(configDir(), { recursive: true });
  await writeFile(join(configDir(), 'session'), 'claude.ai');
  const result = await runCli(['plan', 'status', 'claude']);
  expect(parseJson(result.stdout)).toStrictEqual({
    schema_version: '2.0.0',
    ok: true,
    data: {
      profile: 'default',
      state: 'connected',
      auth_method: 'claude.ai',
      subscription_type: 'max',
      claude_version: '2.1.331',
      container_token_present: false,
      next_action: null,
    },
  });
  for (const value of personal) {
    expect(`${result.stdout}${result.stderr}`).not.toContain(value);
  }
});

test('status reports a non-plan sign-in as wrong_auth_method', async () => {
  await mkdir(configDir(), { recursive: true });
  await writeFile(join(configDir(), 'session'), 'console');
  const result = await runCli(['plan', 'status', 'claude']);
  expect(parseJson(result.stdout)).toMatchObject({
    ok: true,
    data: {
      state: 'wrong_auth_method',
      auth_method: 'console',
      next_action: {
        argv: ['malm', 'plan', 'disconnect', 'claude', '--profile', 'default', '--yes'],
      },
    },
  });
});

test('disconnect logs out, removes the profile and a later status is not_connected', async () => {
  await mkdir(configDir(), { recursive: true });
  await writeFile(join(configDir(), 'session'), 'claude.ai');
  const result = await runCli(['plan', 'disconnect', 'claude', '--yes']);
  expect(parseJson(result.stdout)).toStrictEqual({
    schema_version: '2.0.0',
    ok: true,
    data: {
      profile: 'default',
      state: 'not_connected',
      logout: 'completed',
      directory_removed: true,
    },
  });
  await expect(stat(configDir())).rejects.toThrow();
  const status = await runCli(['plan', 'status', 'claude']);
  expect(parseJson(status.stdout)).toMatchObject({ data: { state: 'not_connected' } });
});

test('disconnect in JSON mode requires --yes', async () => {
  const result = await runCli(['plan', 'disconnect', 'claude']);
  expect(parseJson(result.stdout)).toMatchObject({
    ok: false,
    error: { code: 'CLAUDE_PLAN_CONFIRMATION_REQUIRED' },
  });
});

test('status works without the claude binary', async () => {
  vi.stubEnv('PATH', join(workspace, 'empty'));
  const result = await runCli(['plan', 'status', 'claude']);
  expect(parseJson(result.stdout)).toStrictEqual({
    schema_version: '2.0.0',
    ok: true,
    data: {
      profile: 'default',
      state: 'not_connected',
      auth_method: null,
      subscription_type: null,
      claude_version: null,
      container_token_present: false,
      next_action: connectAction(),
    },
  });
});

test('a saved container token reports connected, even without the claude binary', async () => {
  await mkdir(configDir(), { recursive: true });
  await writeFile(join(configDir(), 'oauth-token'), 'sk-ant-oat01-status-sentinel');
  vi.stubEnv('PATH', join(workspace, 'empty'));
  const result = await runCli(['plan', 'status', 'claude']);
  expect(parseJson(result.stdout)).toStrictEqual({
    schema_version: '2.0.0',
    ok: true,
    data: {
      profile: 'default',
      state: 'connected',
      auth_method: null,
      subscription_type: null,
      claude_version: null,
      container_token_present: true,
      next_action: null,
    },
  });
  expect(result.stdout.includes('status-sentinel')).toStrictEqual(false);
});

const containerToken = `sk-ant-oat01-${'a'.repeat(80)}-cli-token-sentinel`;

test('connect --container-token saves the pasted token without printing it', async () => {
  vi.mocked(readClaudeContainerToken).mockResolvedValueOnce(`${containerToken}\n`);
  const result = await runCli(['plan', 'connect', 'claude', '--container-token']);
  expect(parseJson(result.stdout)).toStrictEqual({
    schema_version: '2.0.0',
    ok: true,
    data: { profile: 'default', state: 'container_token_saved' },
  });
  const tokenPath = join(configDir(), 'oauth-token');
  expect(await readFile(tokenPath, 'utf8')).toStrictEqual(containerToken);
  expect((await stat(tokenPath)).mode & 0o777).toBe(0o600);
  expect((await stat(configDir())).mode & 0o777).toBe(0o700);
  expect(result.stdout.includes(containerToken)).toStrictEqual(false);
  expect(result.stderr.includes(containerToken)).toStrictEqual(false);
  expect((await readFile(logPath, 'utf8').catch(() => '')).includes(containerToken)).toStrictEqual(
    false,
  );
  const status = await runCli(['plan', 'status', 'claude']);
  expect(parseJson(status.stdout)).toMatchObject({
    data: { state: 'connected', container_token_present: true },
  });
  expect(status.stdout.includes(containerToken)).toStrictEqual(false);
  await runCli(['plan', 'disconnect', 'claude', '--yes']);
  await expect(stat(tokenPath)).rejects.toThrow();
});

test('the disconnect hint uses the profile that saved the container token', async () => {
  vi.mocked(readClaudeContainerToken).mockResolvedValue(containerToken);
  const outputMode = vi.spyOn(presentation, 'outputMode').mockReturnValue('human');
  try {
    const { stdout } = await runCli(
      ['plan', 'connect', 'claude', '--container-token', '--profile', 'work'],
      'human',
    );
    expect(stdout).toContain('malm plan disconnect claude --profile work');
    expect(stdout).toContain('--claude-plan work against');
    const bare = await runCli(['plan', 'connect', 'claude', '--container-token'], 'human');
    expect(bare.stdout).toContain('--claude-plan against');
    expect(stdout).not.toContain(containerToken);
  } finally {
    outputMode.mockRestore();
  }
});

test('connect --container-token rejects a non-setup token and keeps the profile clean', async () => {
  vi.mocked(readClaudeContainerToken).mockResolvedValueOnce('sk-ant-api03-api-key-sentinel');
  const result = await runCli(['plan', 'connect', 'claude', '--container-token']);
  expect(parseJson(result.stdout)).toMatchObject({
    ok: false,
    error: { code: 'CLAUDE_PLAN_TOKEN_INVALID' },
  });
  expect(result.stdout.includes('api-key-sentinel')).toStrictEqual(false);
  expect(result.stderr.includes('api-key-sentinel')).toStrictEqual(false);
  await expect(stat(join(configDir(), 'oauth-token'))).rejects.toThrow();
});

const expectNoToken = (result: { stdout: string; stderr: string }) => {
  expect(result.stdout.includes(containerToken)).toStrictEqual(false);
  expect(result.stderr.includes(containerToken)).toStrictEqual(false);
};

test('connect runs claude setup-token before reading the pasted token', async () => {
  vi.mocked(readClaudeContainerToken).mockResolvedValueOnce(containerToken);
  const result = await runCli(['plan', 'connect', 'claude', '--container-token']);
  expect(parseJson(result.stdout)).toMatchObject({ ok: true });
  expect(await readFile(logPath, 'utf8')).toContain('argv=setup-token\n');
  expect(await readFile(join(configDir(), 'oauth-token'), 'utf8')).toStrictEqual(containerToken);
  expectNoToken(result);
});

test('CLAUDE_CODE_OAUTH_TOKEN is stored without a prompt or setup-token run', async () => {
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', containerToken);
  vi.mocked(readClaudeContainerToken).mockClear();
  setStdinTty(false);
  const outputMode = vi.spyOn(presentation, 'outputMode').mockReturnValue('human');
  const result = await runCli(['plan', 'connect', 'claude', '--container-token'], 'human');
  outputMode.mockRestore();
  expect(result.stdout).toContain('CLAUDE_CODE_OAUTH_TOKEN environment variable');
  expect(readClaudeContainerToken).not.toHaveBeenCalled();
  expect(await readFile(logPath, 'utf8').catch(() => '')).toStrictEqual('');
  expect(await readFile(join(configDir(), 'oauth-token'), 'utf8')).toStrictEqual(containerToken);
  expectNoToken(result);
});

test('an invalid CLAUDE_CODE_OAUTH_TOKEN is rejected without echoing it', async () => {
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-api03-env-key-sentinel');
  const result = await runCli(['plan', 'connect', 'claude', '--container-token']);
  expect(parseJson(result.stdout)).toMatchObject({
    ok: false,
    error: { code: 'CLAUDE_PLAN_TOKEN_INVALID' },
  });
  expect(result.stdout.includes('env-key-sentinel')).toStrictEqual(false);
  expect(result.stderr.includes('env-key-sentinel')).toStrictEqual(false);
  await expect(stat(join(configDir(), 'oauth-token'))).rejects.toThrow();
});

test('no environment token and no terminal fails with a stable code', async () => {
  setStdinTty(false);
  const result = await runCli(['plan', 'connect', 'claude', '--container-token']);
  expect(parseJson(result.stdout)).toMatchObject({
    ok: false,
    error: { code: 'CLAUDE_PLAN_TOKEN_SOURCE_MISSING' },
  });
  expect(result.stdout).toContain('CLAUDE_CODE_OAUTH_TOKEN');
  await expect(stat(join(configDir(), 'oauth-token'))).rejects.toThrow();
});

test('a failing claude setup-token stops before any paste', async () => {
  vi.stubEnv('CLAUDE_TEST_SETUP_EXIT', '1');
  vi.mocked(readClaudeContainerToken).mockClear();
  const result = await runCli(['plan', 'connect', 'claude', '--container-token']);
  expect(parseJson(result.stdout)).toMatchObject({
    ok: false,
    error: { code: 'CLAUDE_PLAN_SETUP_FAILED' },
  });
  expect(readClaudeContainerToken).not.toHaveBeenCalled();
  await expect(stat(join(configDir(), 'oauth-token'))).rejects.toThrow();
});

test('a missing claude CLI stops with CLAUDE_PLAN_CLI_MISSING', async () => {
  vi.stubEnv('PATH', join(workspace, 'empty'));
  vi.mocked(readClaudeContainerToken).mockClear();
  const result = await runCli(['plan', 'connect', 'claude', '--container-token']);
  expect(parseJson(result.stdout)).toMatchObject({
    ok: false,
    error: { code: 'CLAUDE_PLAN_CLI_MISSING' },
  });
  expect(readClaudeContainerToken).not.toHaveBeenCalled();
});

test('a redirected stdout stops before setup-token can print into it', async () => {
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
  const result = await runCli(['plan', 'connect', 'claude', '--container-token']);
  expect(parseJson(result.stdout)).toMatchObject({
    ok: false,
    error: { code: 'CLAUDE_PLAN_TOKEN_SOURCE_MISSING' },
  });
  expect(await readFile(logPath, 'utf8').catch(() => '')).toStrictEqual('');
});
