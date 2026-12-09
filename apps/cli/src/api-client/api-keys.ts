import type { Command } from 'commander';
import type { z } from 'zod';
import { apiKeyCreatedSchema, apiKeyListSchema } from '@malm/contracts';
import { apiKeyRevokeResponseSchema } from './api-keys.schema.ts';
import type { accountOptionsSchema } from './account.schema.ts';
import { loadAccount } from './account.ts';
import { requestApiJson } from './client.ts';
import { printResult, type OutputMode } from '../presentation.ts';

type ApiKeyAccount = Awaited<ReturnType<typeof loadAccount>>;

export const apiKeysPath = (account: ApiKeyAccount, suffix = '') =>
  `/v1/orgs/${account.identity.organization.id}/api-keys${suffix}`;

/** Creates a key; `key` is the secret and appears in this response only. */
export const createApiKey = (account: ApiKeyAccount, name: string) =>
  requestApiJson(account.origin, account.key, apiKeysPath(account), apiKeyCreatedSchema, {
    method: 'POST',
    statuses: [201],
    json: { name },
  });

export const listApiKeys = (account: ApiKeyAccount) =>
  requestApiJson(account.origin, account.key, apiKeysPath(account), apiKeyListSchema);

export const deleteApiKey = async (account: ApiKeyAccount, id: string) => {
  await requestApiJson(
    account.origin,
    account.key,
    apiKeysPath(account, `/${encodeURIComponent(id)}`),
    apiKeyRevokeResponseSchema,
    {
      method: 'DELETE',
      statuses: [204],
    },
  );
  return { id, deleted: true };
};

export const registerApiKeyCommands = (
  program: Command,
  account: () => z.infer<typeof accountOptionsSchema>,
  mode: () => OutputMode,
) => {
  const keys = program
    .command('api-keys')
    .description('Manage organization API keys for CLI and CI access');

  keys
    .command('create <name>')
    .description('Create an organization API key and show it once')
    .action(async (name: string) => {
      const selected = await loadAccount(account());
      const created = await createApiKey(selected, name);
      printResult(created, mode(), {
        title: 'Organization API key created',
        fields: [
          ['Name', created.name],
          ['Start', created.start],
          ['Key', created.key],
          ['Expires', created.expires_at],
        ],
        next: 'Store this key now; it is shown only once and will not be shown again.',
      });
    });

  keys
    .command('list')
    .description('List this organization’s API keys without their secrets')
    .action(async () => {
      const selected = await loadAccount(account());
      const result = await listApiKeys(selected);
      printResult(result, mode(), {
        title: 'Organization API keys',
        fields: result.items.map((key): [string, string] => [
          `${key.name} · ${key.start}`,
          `Expires ${key.expires_at} · last used ${key.last_used_at ?? 'never'}`,
        ]),
        next: 'Run malm api-keys create <name> to add a key, or malm api-keys delete <api_key_id> to revoke one.',
      });
    });

  keys
    .command('delete <api_key_id>')
    .description('Delete an organization API key; the next request with it is refused')
    .action(async (apiKeyId: string) => {
      const selected = await loadAccount(account());
      const result = await deleteApiKey(selected, apiKeyId);
      printResult(result, mode(), {
        title: 'Organization API key deleted',
        fields: [['Key', result.id]],
        next: 'Run malm api-keys list to check the remaining keys.',
      });
    });
};
