import type { Command } from 'commander';
import type { z } from 'zod';
import { CliError } from '../../errors.ts';
import {
  connectionAuthSchema,
  connectionOAuthStartReceiptSchema,
  connectionUseSchema,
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
type AccountOptions = () => z.infer<typeof accountOptionsSchema>;
type SaveAction = 'add' | 'replace' | 'delete';
type SaveOptions = {
  use?: string;
  destination?: string[];
  field?: string[];
  fromEnv?: string;
  oauthConfig?: string;
  valuesStdin?: boolean;
  secretStdin?: boolean;
};

const registerList = (command: Command, accountOptions: AccountOptions, mode: () => OutputMode) => {
  command
    .command('list')
    .description('Show names, uses, credential field names, scopes and authorization status')
    .action(async () => {
      const result = await listConnections(await loadAccount(accountOptions()));
      printResult(result, mode(), {
        title: 'Organization connections',
        fields: result.items.map((item) => [
          item.name,
          `${item.use} · ${item.status} · ${item.check_status} · r${String(item.revision)} · ${item.fields.join(', ')}`,
        ]),
        next: 'Reference a connection by name in eval setup, or run malm connections authorize <name> to authorize one.',
      });
    });
};

const registerAuthorize = (
  command: Command,
  accountOptions: AccountOptions,
  mode: () => OutputMode,
) => {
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
};

const inputError = (message: string, hint: string) =>
  new CliError({ code: 'CONNECTION_INPUT_INVALID', message, hint });

const prompts =
  'Check connections --help and supply credentials through hidden prompts or an approved stdin pipe.';

const checkOAuthInput = (options: SaveOptions) => {
  if (options.oauthConfig && (options.field || options.fromEnv !== undefined)) {
    throw inputError('Choose --field, --from-env or --oauth-config.', prompts);
  }
};

const checkSaveInput = (options: SaveOptions) => {
  const stdin = options.valuesStdin === true || options.secretStdin === true;
  if (options.valuesStdin && options.secretStdin) {
    throw inputError('Choose either --values-stdin or --secret-stdin.', prompts);
  }
  if (options.fromEnv !== undefined && stdin) {
    throw inputError(
      'Choose --from-env or an approved stdin pipe, not both.',
      'Check connections --help and supply credentials through one input method.',
    );
  }
  checkOAuthInput(options);
};

const useHint =
  'Pass --use trial for a value delivered into trials, model for a model provider key, or sandbox for a sandbox provider key.';

/** `add` requires a valid --use; the stored use never changes afterwards. */
const addUse = (action: SaveAction, use: string | undefined) => {
  if (action !== 'add') {
    return {};
  }
  if (use === undefined) {
    throw new CliError({
      code: 'CONNECTION_INPUT_REQUIRED',
      message: 'connections add requires --use.',
      hint: useHint,
    });
  }
  const parsed = connectionUseSchema.safeParse(use);
  if (!parsed.success) {
    throw inputError(`--use must be trial, model or sandbox, not ${use}.`, useHint);
  }
  return { use: parsed.data };
};

const oauthInput = async (path: string | undefined) =>
  path ? { auth: await readLocalJson(path, connectionAuthSchema) } : {};

const saveInput = async (options: SaveOptions) => ({
  ...(options.destination ? { destinations: options.destination } : {}),
  ...(options.field ? { fields: options.field } : {}),
  ...(options.fromEnv === undefined ? {} : { fromEnv: options.fromEnv }),
  ...(await oauthInput(options.oauthConfig)),
  valuesStdin: options.valuesStdin === true,
  secretStdin: options.secretStdin === true,
});

const savedNext = (action: SaveAction, oauth: boolean) => {
  if (action === 'delete') {
    return 'Run malm connections list to check the remaining connections.';
  }
  return oauth
    ? 'Complete connections authorize, then rerun eval setup. Actual interface access is checked separately.'
    : 'Reuse its named fields in eval setup. Configure an explicit sandbox connection check where the interface needs one.';
};

const saveCommand = (command: Command, action: SaveAction) => {
  const item = command
    .command(`${action} <name>`)
    .description(
      action === 'delete'
        ? 'Block future credential delivery; does not revoke at the provider or stop running work'
        : 'Save encrypted named fields; never put values in arguments',
    );
  if (action === 'add') {
    item
      .option('--use <use>', 'Who receives the value: trial, model or sandbox (required)')
      .requiredOption('--destination <origins...>', 'Approved HTTPS origins')
      .option('--field <names...>', 'Named credential fields for a static connection')
      .option('--from-env <VAR>', 'Read a single `value` field from this environment variable')
      .option('--oauth-config <path>', 'Nonsecret standard OAuth client configuration JSON');
  }
  if (action === 'replace') {
    item.option('--from-env <VAR>', 'Read a single `value` field from this environment variable');
  }
  if (action !== 'delete') {
    item
      .option('--values-stdin', 'Read a credential JSON object from an approved pipe')
      .option('--secret-stdin', 'Read one raw credential value from an approved pipe');
  }
  return item;
};

const registerSave = (
  command: Command,
  action: SaveAction,
  context: { accountOptions: AccountOptions; mode: () => OutputMode },
) => {
  saveCommand(command, action).action(async (name: string, options: SaveOptions) => {
    checkSaveInput(options);
    const use = addUse(action, options.use);
    const account = await loadAccount(context.accountOptions());
    const result = await saveConnection(account, {
      ...(await saveInput(options)),
      ...use,
      name,
      action,
      human: context.mode() === 'human',
    });
    printResult(result, context.mode(), {
      title: action === 'delete' ? 'Connection deleted' : 'Connection saved',
      fields: [
        ['Connection', result.name],
        ['Use', result.use],
        ['Authorization', result.check_status],
      ],
      next: savedNext(action, result.auth.type === 'oauth2'),
    });
  });
};

export const registerConnectionCommands = (
  program: Command,
  accountOptions: AccountOptions,
  mode: () => OutputMode,
) => {
  const command = program
    .command('connections')
    .description('Manage encrypted organization connections for CLI, MCP and plugin evals');
  registerList(command, accountOptions, mode);
  registerAuthorize(command, accountOptions, mode);
  for (const action of ['add', 'replace', 'delete'] as const) {
    registerSave(command, action, { accountOptions, mode });
  }
};
