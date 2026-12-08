import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { malmHome } from '../home.ts';
import { CliError } from '../errors.ts';
import { errorCode } from '@malm/os-compat';

// Any of these would make Claude Code bill an API key or another provider instead of the plan.
const STRIPPED_ENV: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
]);

export const claudePlanConfigDir = (profile: string) =>
  join(malmHome(), 'agents', 'claude', profile);

export const claudePlanContainerTokenPath = (profile: string) =>
  join(claudePlanConfigDir(profile), 'oauth-token');

const claudeMissingError = () =>
  new CliError({
    code: 'AI_PROVIDER_CLI_MISSING',
    message: 'The Claude Code CLI is not installed or is not available on PATH.',
    hint: 'Install Claude Code with npm install --global @anthropic-ai/claude-code, then retry malm ai-providers add claude-plan.',
    details: { install: 'npm install --global @anthropic-ai/claude-code' },
  });

const claudeSpawnError = () =>
  new CliError({
    code: 'AI_PROVIDER_CLI_FAILED',
    message: 'The Claude Code CLI could not be started.',
    hint: 'Check that claude runs on this host, then retry malm ai-providers add claude-plan.',
    details: { reason: 'spawn_failed' },
  });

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

/** Run `claude setup-token` on the user's terminal; its screen and token never pass through Malm. */
export const runClaudeSetupToken = async () => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !STRIPPED_ENV.has(name)),
  );
  const child = spawn('claude', ['setup-token'], { env, stdio: 'inherit' });
  const code = await waitForExit(child).catch(mapSpawnError);
  if (code !== 0) {
    throw new CliError({
      code: 'AI_PROVIDER_SETUP_FAILED',
      message: 'claude setup-token did not finish successfully, so no token was saved.',
      hint: 'Run malm ai-providers add claude-plan again and approve the sign-in in the browser.',
    });
  }
};
