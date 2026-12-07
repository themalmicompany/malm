import type { Command } from 'commander';
import type { z } from 'zod';
import { CliError } from '../../errors.ts';
import {
  connectionAuthSchema,
  connectionOAuthStartReceiptSchema,
  toJsonValue,
} from '@malm/contracts';
import type { accountOptionsSchema } from '../account.schema.ts';
import { loadAccount, accountArguments } from '../account.ts';
import { readLocalJson } from '../files/local.ts';
import { requestApiJson } from '../client.ts';
import type { OutputMode } from '../../presentation.ts';
import { printResult } from '../../presentation.ts';
import { saveConnection, selectConnection, listConnections, connectionPath } from './client.ts';

export const authorizeConnection = async (
  account: Awaited<ReturnType<typeof loadAccount>>,
  name: string,
  poll = false,
) => {
  const selected = await selectConnection(account, name);
  if (!selected) {
    throw new CliError({
      code: 'CONNECTION_NOT_FOUND',
      message: 'Named connection not found in this organization.',
      hint: 'Run connections list with the intended profile, API origin and organization.',
    });
  }
  if (selected.auth.type !== 'oauth2') {
    throw new CliError({
      code: 'CONNECTION_OAUTH_NOT_REQUIRED',
      message:
        'This connection uses supplied credentials. Test its actual interface during eval preparation.',
      hint: 'Use eval setup and an explicit connection_check command if the CLI/plugin needs a connection probe.',
    });
  }
  const result = await requestApiJson(
    account.origin,
    account.key,
    connectionPath(account, `/${selected.id}/oauth/${poll ? 'poll' : 'authorize'}`),
    connectionOAuthStartReceiptSchema,
    { method: 'POST', json: toJsonValue({ expected_revision: selected.revision }) },
  );
  return {
    ...result,
    connection: name,
    revision: selected.revision,
    next_action:
      result.status === 'authorized'
        ? null
        : {
            argv: [
              'malm',
              ...accountArguments(account),
              'connections',
              'authorize',
              name,
              '--poll',
            ],
          },
  };
};
export const registerConnectionCommands = (
  program: Command,
  accountOptions: () => z.infer<typeof accountOptionsSchema>,
  mode: () => OutputMode,
) => {
  const command = program
    .command('connections')
    .description('Manage encrypted organization connections for CLI, MCP and plugin evals');
  command
    .command('list')
    .description('Show names, credential field names, scopes and authorization status')
    .action(async () => {
      const result = await listConnections(await loadAccount(accountOptions()));
      printResult(result, mode(), {
        title: 'Organization connections',
        fields: result.items.map((item) => [
          item.name,
          `${item.status} · ${item.check_status} · r${String(item.revision)} · ${item.fields.join(', ')}`,
        ]),
      });
    });
  command
    .command('authorize <name>')
    .description('Start standard OAuth consent; --poll checks consent without starting again')
    .option('--poll', 'Poll an existing browser/device authorization')
    .action(async (name: string, options: { poll?: boolean }) => {
      const result = await authorizeConnection(
        await loadAccount(accountOptions()),
        name,
        options.poll === true,
      );
      const fields: [string, string][] = [['Connection', name]];
      if (result.authorization_url) {
        fields.push(['Open', result.authorization_url]);
      }
      if (result.verification_uri) {
        fields.push(['Open', result.verification_uri]);
      }
      if (result.user_code) {
        fields.push(['Code', result.user_code]);
      }
      printResult(result, mode(), {
        title:
          result.status === 'authorized'
            ? 'Connection authorized'
            : 'Complete authorization in your browser',
        fields,
        next: 'Return to eval setup after authorization. This has not started an evaluation.',
      });
    });
  for (const action of ['add', 'replace', 'delete'] as const) {
    const item = command
      .command(`${action} <name>`)
      .description(
        action === 'delete'
          ? 'Block future credential delivery; does not revoke at the provider or stop running work'
          : 'Save encrypted named fields; never put values in arguments',
      );
    if (action === 'add') {
      item
        .requiredOption('--destination <origins...>', 'Approved HTTPS origins')
        .option('--field <names...>', 'Named credential fields for a static connection')
        .option('--value-env <name>', 'Read a single `value` field from this environment variable')
        .option('--oauth-config <path>', 'Nonsecret standard OAuth client configuration JSON');
    }
    if (action === 'replace') {
      item.option(
        '--value-env <name>',
        'Read a single `value` field from this environment variable',
      );
    }
    if (action !== 'delete') {
      item
        .option('--values-stdin', 'Read a credential JSON object from an approved pipe')
        .option('--secret-stdin', 'Read one raw credential value from an approved pipe');
    }
    item.action(
      async (
        name: string,
        options: {
          destination?: string[];
          field?: string[];
          valueEnv?: string;
          oauthConfig?: string;
          valuesStdin?: boolean;
          secretStdin?: boolean;
        },
      ) => {
        if (options.valuesStdin && options.secretStdin) {
          throw new CliError({
            code: 'CONNECTION_INPUT_INVALID',
            message: 'Choose either --values-stdin or --secret-stdin.',
            hint: 'Check connections --help and supply credentials through hidden prompts or an approved stdin pipe.',
          });
        }
        if (options.valueEnv !== undefined && (options.valuesStdin || options.secretStdin)) {
          throw new CliError({
            code: 'CONNECTION_INPUT_INVALID',
            message: 'Choose --value-env or an approved stdin pipe, not both.',
            hint: 'Check connections --help and supply credentials through one input method.',
          });
        }
        if (options.oauthConfig && (options.field || options.valueEnv !== undefined)) {
          throw new CliError({
            code: 'CONNECTION_INPUT_INVALID',
            message: 'Choose --field, --value-env or --oauth-config.',
            hint: 'Check connections --help and supply credentials through hidden prompts or an approved stdin pipe.',
          });
        }
        const account = await loadAccount(accountOptions());
        const result = await saveConnection(
          account,
          name,
          action,
          {
            ...(options.destination ? { destinations: options.destination } : {}),
            ...(options.field ? { fields: options.field } : {}),
            ...(options.valueEnv !== undefined ? { valueEnv: options.valueEnv } : {}),
            ...(options.oauthConfig
              ? { auth: await readLocalJson(options.oauthConfig, connectionAuthSchema) }
              : {}),
            valuesStdin: options.valuesStdin === true,
            secretStdin: options.secretStdin === true,
          },
          mode() === 'human',
        );
        printResult(result, mode(), {
          title: action === 'delete' ? 'Connection deleted' : 'Connection saved',
          fields: [
            ['Connection', result.name],
            ['Authorization', result.check_status],
          ],
          ...(action === 'delete'
            ? {}
            : {
                next:
                  result.auth.type === 'oauth2'
                    ? 'Complete connections authorize, then rerun eval setup. Actual interface access is checked separately.'
                    : 'Reuse its named fields in eval setup. Configure an explicit sandbox connection check where the interface needs one.',
              }),
        });
      },
    );
  }
};
