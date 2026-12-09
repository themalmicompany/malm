import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { readClaudePlanToken } from '../ai-providers/claude-plan.ts';
import { readClaudeContainerToken } from './container-token.ts';
import type * as ContainerToken from './container-token.ts';

vi.mock('./container-token.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ContainerToken>()),
  readClaudeContainerToken: vi.fn(),
}));

// Logs each call and the credential variables it saw; `setup-token` exits as told.
const FAKE_CLAUDE = `#!/bin/sh
{
  printf 'argv=%s\\n' "$*"
  printf 'anthropic_api_key=%s\\n' "\${ANTHROPIC_API_KEY-<unset>}"
  printf 'oauth_token=%s\\n' "\${CLAUDE_CODE_OAUTH_TOKEN-<unset>}"
} >> "$CLAUDE_TEST_LOG"
[ "$1" = setup-token ] && exit "\${CLAUDE_TEST_SETUP_EXIT:-0}"
exit 0
`;

const token = `sk-ant-oat01-${'a'.repeat(80)}-container-token-sentinel`;
const paste = { fromEnv: undefined, interactive: true };

let workspace: string;
let logPath: string;

const setTty = (value: boolean | undefined) => {
  for (const stream of [process.stdin, process.stdout, process.stderr]) {
    Object.defineProperty(stream, 'isTTY', { value, configurable: true });
  }
};

const log = () => readFile(logPath, 'utf8').catch(() => '');

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'malm-claude-plan-'));
  const bin = join(workspace, 'bin');
  logPath = join(workspace, 'claude.log');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'claude'), FAKE_CLAUDE);
  await chmod(join(bin, 'claude'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
  vi.stubEnv('CLAUDE_TEST_LOG', logPath);
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-api03-api-key-sentinel');
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', token);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.mocked(readClaudeContainerToken).mockReset().mockResolvedValue(token);
  setTty(true);
});

afterEach(async () => {
  setTty(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(workspace, { recursive: true, force: true });
});

test('the paste flow runs claude setup-token, without plan-overriding credentials, before reading', async () => {
  expect(await readClaudePlanToken(paste)).toBe(token);
  expect(await log()).toBe('argv=setup-token\nanthropic_api_key=<unset>\noauth_token=<unset>\n');
  expect(readClaudeContainerToken).toHaveBeenCalledTimes(1);
});

test('a failing claude setup-token stops before any paste', async () => {
  vi.stubEnv('CLAUDE_TEST_SETUP_EXIT', '1');
  await expect(readClaudePlanToken(paste)).rejects.toMatchObject({
    code: 'AI_PROVIDER_SETUP_FAILED',
  });
  expect(readClaudeContainerToken).not.toHaveBeenCalled();
});

test('a missing claude CLI stops with AI_PROVIDER_CLI_MISSING', async () => {
  vi.stubEnv('PATH', join(workspace, 'empty'));
  await expect(readClaudePlanToken(paste)).rejects.toMatchObject({
    code: 'AI_PROVIDER_CLI_MISSING',
  });
  expect(readClaudeContainerToken).not.toHaveBeenCalled();
});

test('a redirected stdout stops before setup-token can print into it', async () => {
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
  await expect(readClaudePlanToken(paste)).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' });
  expect(await log()).toBe('');
});
