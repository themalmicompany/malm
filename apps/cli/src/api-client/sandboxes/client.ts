import { sandboxSettingsSchema, toJsonValue, type SandboxSettings } from '@malm/contracts';
import type { loadAccount } from '../account.ts';
import { requestApiJson } from '../client.ts';
import { CliError } from '../../errors.ts';

export type SandboxAccount = Awaited<ReturnType<typeof loadAccount>>;

export const sandboxPath = (account: SandboxAccount) =>
  `/v1/orgs/${account.identity.organization.id}/sandbox`;

export const listSandboxes = (account: SandboxAccount): Promise<SandboxSettings> =>
  requestApiJson(account.origin, account.key, sandboxPath(account), sandboxSettingsSchema);

/**
 * Choose the organization's sandbox; `kubernetes` takes no secret. Repeating the
 * same choice is safe, so an unconfirmed write points at reading it back.
 */
export const chooseSandbox = async (
  account: SandboxAccount,
  provider: string,
  secret: string | undefined,
): Promise<SandboxSettings> => {
  try {
    return await requestApiJson(
      account.origin,
      account.key,
      sandboxPath(account),
      sandboxSettingsSchema,
      {
        method: 'PUT',
        json: toJsonValue(secret === undefined ? { provider } : { provider, secret }),
      },
    );
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw new CliError({
      code: 'SANDBOX_CHANGE_UNCERTAIN',
      message: 'The sandbox change was not confirmed.',
      hint: 'Run malm sandboxes list to check the selection; choosing the same sandbox again is safe.',
    });
  }
};
