import { confirm } from '@clack/prompts';
import { CliError } from '../errors.ts';
import { accountOptionsSchema } from '../api-client/account.schema.ts';
import { printResult, shellArgument, type OutputMode } from '../presentation.ts';
import { disconnectClaudePlan, runClaudeSetupToken, statusClaudePlan } from './connection.ts';
import { readClaudeContainerToken, saveClaudeContainerToken } from './container-token.ts';

const profileError = () =>
  new CliError({
    code: 'CLAUDE_PLAN_PROFILE_INVALID',
    message: 'The Claude plan profile name is invalid.',
    hint: 'Use a name of up to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.',
  });

const confirmationRequired = () =>
  new CliError({
    code: 'CLAUDE_PLAN_CONFIRMATION_REQUIRED',
    message: 'Disconnecting a Claude plan deletes its local credential and needs confirmation.',
    hint: 'Run malm plan disconnect claude --profile <name> --yes in a non-interactive context.',
  });

const disconnectCancelled = () =>
  new CliError({
    code: 'CLAUDE_PLAN_DISCONNECT_CANCELLED',
    message: 'Disconnect was cancelled; the local credential was kept.',
    hint: 'Run malm plan disconnect claude again and confirm, or pass --yes.',
  });

const argvText = (argv: string[]) => argv.map(shellArgument).join(' ');

export const claudePlanProfile = (value: unknown): string => {
  const parsed = accountOptionsSchema.shape.profile.safeParse(value);
  if (!parsed.success) {
    throw profileError();
  }
  return parsed.data;
};

const tokenSourceMissing = () =>
  new CliError({
    code: 'CLAUDE_PLAN_TOKEN_SOURCE_MISSING',
    message:
      'No Claude setup token is available: CLAUDE_CODE_OAUTH_TOKEN is unset and this is not an interactive terminal.',
    hint: 'Set CLAUDE_CODE_OAUTH_TOKEN to a token from claude setup-token, or run malm plan connect claude --container-token in an interactive terminal.',
  });

/** The environment token wins; otherwise run claude setup-token and read the pasted token. */
const obtainToken = async (): Promise<{ token: string; fromEnvironment: boolean }> => {
  const fromEnv = process.env['CLAUDE_CODE_OAUTH_TOKEN'];
  if (fromEnv !== undefined && fromEnv !== '') {
    return { token: fromEnv, fromEnvironment: true };
  }
  // setup-token prints the token; a redirected stdout or stderr would capture it.
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) {
    throw tokenSourceMissing();
  }
  await runClaudeSetupToken();
  process.stderr.write('Paste the token shown above (input is hidden): ');
  const token = await readClaudeContainerToken(process.stdin);
  process.stderr.write('\n');
  return { token, fromEnvironment: false };
};

export const connectClaudeCommand = async (
  profile: string,
  mode: () => OutputMode,
): Promise<void> => {
  const { token, fromEnvironment } = await obtainToken();
  const result = await saveClaudeContainerToken(profile, token);
  printResult(result, mode(), {
    title: 'Claude container token saved',
    fields: [
      ['Profile', result.profile],
      ['Token file', 'oauth-token (0600)'],
      ['Source', fromEnvironment ? 'CLAUDE_CODE_OAUTH_TOKEN environment variable' : 'Pasted'],
    ],
    next: `Run malm eval execute --evaluation <evaluation-id> --claude-plan${result.profile === 'default' ? '' : ` ${result.profile}`} against a local server started with malm server up. The token stays on this machine and is never printed. Remove it with ${argvText(['malm', 'plan', 'disconnect', 'claude', '--profile', result.profile])}.`,
  });
};

const statusArgv = (profile: string) => ['malm', 'plan', 'status', 'claude', '--profile', profile];

export const statusClaudeCommand = async (
  profile: string,
  mode: () => OutputMode,
): Promise<void> => {
  const result = await statusClaudePlan(profile);
  const next = argvText(result.next_action?.argv ?? []);
  printResult(result, mode(), {
    title:
      result.state === 'connected'
        ? 'Claude plan connected'
        : result.state === 'wrong_auth_method'
          ? 'Wrong credential mode for a Claude plan'
          : 'Claude plan not connected',
    tone: result.state === 'connected' ? 'success' : 'warning',
    fields: [
      ['Profile', result.profile],
      ['State', result.state],
      ['Auth method', result.auth_method ?? 'None'],
      ['Subscription', result.subscription_type ?? 'None'],
      ['Claude Code version', result.claude_version ?? 'Unavailable'],
      ['Container token', result.container_token_present ? 'Saved' : 'None'],
    ],
    next:
      result.state === 'connected'
        ? 'No action needed. This plan session stays on this machine and is separate from Malm account sign-in and evaluation API keys.'
        : result.state === 'wrong_auth_method'
          ? `This profile is signed in without a Claude plan. Run ${next}, then connect a Claude plan.`
          : `Run ${next} and approve sign-in with a Claude Pro or Max plan.`,
  });
};

export const disconnectClaudeCommand = async (
  profile: string,
  yes: boolean,
  mode: () => OutputMode,
): Promise<void> => {
  if (!yes) {
    if (mode() === 'json' || !process.stdin.isTTY) {
      throw confirmationRequired();
    }
    const approved = await confirm({
      message: `Disconnect the Claude plan for profile "${profile}" and delete its local Claude Code directory?`,
    });
    if (approved !== true) {
      throw disconnectCancelled();
    }
  }
  const result = await disconnectClaudePlan(profile);
  printResult(result, mode(), {
    title: 'Claude plan disconnected',
    fields: [
      ['Profile', result.profile],
      ['State', result.state],
      ['Claude logout', result.logout],
      ['Directory', result.directory_removed ? 'Deleted' : 'Not present'],
    ],
    next: `Run ${argvText(statusArgv(profile))} to confirm the profile is disconnected.`,
  });
};
