import type { Command } from 'commander';
import type { z } from 'zod';
import { secretNameSchema } from '@malm/contracts';
import type { accountOptionsSchema } from '../account.schema.ts';
import { loadAccount } from '../account.ts';
import type { OutputMode } from '../../presentation.ts';
import { printResult } from '../../presentation.ts';
import { CliError } from '../../errors.ts';
import { chooseSandbox, listSandboxes } from './client.ts';

type AccountOptions = () => z.infer<typeof accountOptionsSchema>;

/**
 * `--secret` names a secret; it never carries the key. Provider and secret
 * combinations are the API's to judge, so their codes stay the server's.
 */
const checkSecretName = (secret: string | undefined) => {
  if (secret !== undefined && !secretNameSchema.safeParse(secret).success) {
    throw new CliError({
      code: 'SANDBOX_INPUT_INVALID',
      message: 'The secret name is invalid.',
      hint: 'Pass the secret’s name (lowercase letters, digits and dashes, starting with a letter), never the key itself.',
    });
  }
};

const registerList = (command: Command, accountOptions: AccountOptions, mode: () => OutputMode) => {
  command
    .command('list')
    .description('List the sandbox providers and where this organization runs trials')
    .action(async () => {
      const account = await loadAccount(accountOptions());
      const result = await listSandboxes(account);
      const selected = result.selection.provider;
      printResult(result, mode(), {
        title: 'Sandbox providers',
        fields: [
          [
            'Selected',
            result.selection.secret === null
              ? selected
              : `${selected} · secret ${result.selection.secret}`,
          ],
          ...result.providers.map(
            ({ provider, verified }) =>
              [
                provider,
                verified
                  ? `verified${provider === selected ? ' · selected' : ''}`
                  : `not verified${provider === selected ? ' · selected' : ''}`,
              ] as const,
          ),
        ],
        next: 'Run malm sandboxes use <provider> to choose where this organization’s trials run.',
      });
    });
};

const registerUse = (command: Command, accountOptions: AccountOptions, mode: () => OutputMode) => {
  command
    .command('use')
    .argument('<provider>', 'kubernetes, or a provider from malm sandboxes list')
    .description('Choose where this organization’s trials run')
    .option(
      '--secret <name>',
      'Name of the sandbox secret holding the provider API key; never the key itself',
    )
    .action(async (provider: string, options: { secret?: string }) => {
      checkSecretName(options.secret);
      const account = await loadAccount(accountOptions());
      const result = await chooseSandbox(account, provider, options.secret);
      const entry = result.providers.find((item) => item.provider === result.selection.provider);
      const fields: [string, string][] = [['Provider', result.selection.provider]];
      if (result.selection.secret !== null) {
        fields.push(['Secret', result.selection.secret]);
      }
      fields.push([
        'Verified',
        entry?.verified === true ? 'yes' : 'no; the shared sandbox test suite has not passed on it',
      ]);
      printResult(result, mode(), {
        title: `Sandbox set to ${result.selection.provider}`,
        fields,
        next: `Run malm eval execute --evaluation <id> to run trials on ${result.selection.provider}.`,
      });
    });
};

export const registerSandboxCommands = (
  program: Command,
  accountOptions: AccountOptions,
  mode: () => OutputMode,
): void => {
  const command = program
    .command('sandboxes')
    .description('Choose where trials run: Kubernetes or a Harbor sandbox provider');
  registerList(command, accountOptions, mode);
  registerUse(command, accountOptions, mode);
};
