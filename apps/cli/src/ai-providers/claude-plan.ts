import { rm } from 'node:fs/promises';
import { errorCode } from '@malm/os-compat';
import { claudePlanContainerTokenPath, runClaudeSetupToken } from '../claude-plan/connection.ts';
import {
  readClaudeContainerToken,
  saveClaudeContainerToken,
} from '../claude-plan/container-token.ts';
import { serverError } from '../server/failures.ts';
import { withServerMutationLock } from '../server/state.ts';
import { claudePlanModels, deleteClaudePlanSecret, writeClaudePlanSecret } from './plan-secret.ts';
import { invalidArguments, readCredentialFromEnv } from './provider-key.ts';
import {
  confirmRemoval,
  ensureController,
  prepareChange,
  reloadGateway,
  type AiProviderSelection,
} from './providers.ts';
import { readModelConfigSecret } from '../server/lifecycle/secrets/model-config.ts';
import { k3dTarget } from '../server/lifecycle/names.ts';

/** The one token file `eval execute` copies into each plan execution's Secret. */
export const claudePlanProfile = 'default';

const setupToken = {
  label: 'Claude setup token',
  variable: 'CLAUDE_CODE_OAUTH_TOKEN',
  command: 'malm ai-providers add claude-plan',
};

/** The token from a named variable, or `claude setup-token` and a hidden paste; never a flag value. */
export const readClaudePlanToken = async (source: {
  fromEnv: string | true | undefined;
  interactive: boolean;
}): Promise<string> => {
  if (source.fromEnv !== undefined) {
    return readCredentialFromEnv(setupToken, source.fromEnv);
  }
  // setup-token prints the token; a redirected stdout or stderr would capture it.
  if (!source.interactive || !process.stdout.isTTY || !process.stderr.isTTY) {
    throw invalidArguments(
      'No Claude setup token was given, and this is not an interactive terminal.',
      'Export a token from claude setup-token as CLAUDE_CODE_OAUTH_TOKEN and run malm ai-providers add claude-plan --from-env.',
    );
  }
  await runClaudeSetupToken();
  process.stderr.write('Paste the token shown above (input is hidden): ');
  const token = await readClaudeContainerToken(process.stdin);
  process.stderr.write('\n');
  return token;
};

/**
 * Save the token on this machine (for each execution's Secret) and as a cluster
 * Secret (for server-side work), then serve the plan's models.
 */
export const addClaudePlan = (
  selection: AiProviderSelection,
  source: { fromEnv: string | true | undefined; interactive: boolean },
) =>
  withServerMutationLock(async () => {
    const { run } = selection;
    const change = await prepareChange(selection);
    const token = await readClaudePlanToken(source);
    // Validates the token before the cluster sees it.
    await saveClaudeContainerToken(claudePlanProfile, token);
    const controller = await ensureController(selection, change);
    const action = await writeClaudePlanSecret(run, token);
    const gateway = await reloadGateway(run, await readModelConfigSecret(run, k3dTarget()));
    return {
      provider: 'claude-plan' as const,
      action,
      models: [...claudePlanModels],
      gateway,
      controller,
    };
  });

export const removeClaudePlan = (
  selection: AiProviderSelection,
  confirmation: { yes: boolean; interactive: boolean },
) =>
  withServerMutationLock(async () => {
    const { run } = selection;
    const change = await prepareChange(selection);
    await confirmRemoval({ provider: 'claude-plan', label: 'Claude plan' }, confirmation);
    const secretRemoved = await deleteClaudePlanSecret(run);
    const path = claudePlanContainerTokenPath(claudePlanProfile);
    const fileRemoved = await rm(path).then(
      () => true,
      (error: unknown) => {
        if (errorCode(error) === 'ENOENT') {
          return false;
        }
        throw serverError(
          'AI_PROVIDER_TOKEN_WRITE_FAILED',
          'The Claude plan token saved on this machine could not be deleted.',
          `Check the permissions of ${path}, then run malm ai-providers remove claude-plan --yes again.`,
        );
      },
    );
    // A server with no gateway Secret serves no plan models, so there is nothing to reload.
    const gateway =
      change.model_config_secret_created === true
        ? await reloadGateway(run, await readModelConfigSecret(run, k3dTarget()))
        : ('unchanged' as const);
    return { provider: 'claude-plan' as const, removed: secretRemoved || fileRemoved, gateway };
  });
