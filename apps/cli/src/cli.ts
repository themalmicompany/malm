import { Command, type CommanderError } from 'commander';
import { CliError } from './errors.ts';
import { registerCommands } from './commands.ts';
import { apiClientError } from './api-client/client.ts';
import { accountOptionsSchema, defaultProfile } from './api-client/account.schema.ts';
import {
  accountIdentityLine,
  loginAccount,
  logoutAccount,
  saveAccount,
  whoAmI,
} from './api-client/account.ts';
import { outputMode, printResult, shellArgument, type OutputMode } from './presentation.ts';
import { registerConnectionCommands } from './api-client/connections/commands.ts';
import { registerEvaluationCommands } from './api-client/evals/commands.ts';
import { registerModelUsageCommands } from './api-client/model-usage.ts';
import { registerApiKeyCommands } from './api-client/api-keys.ts';
import { inspectSkills } from './api-client/management/lifecycle.ts';
import { managementOptionsSchema } from './api-client/management/lifecycle.schema.ts';
import type { z } from 'zod';

declare const MALM_CLI_VERSION: string;

const createProgram = () =>
  new Command()
    .name('malm')
    .description(
      'Malm: API-based evaluations\n\nStart in an evaluation project: malm eval setup --init\nInspect local progress: malm status',
    )
    .version(MALM_CLI_VERSION)
    .option('--json', 'Emit one stable JSON result')
    .option(
      '--api-origin <origin>',
      'API origin; overrides MALM_API_ORIGIN and the recorded local server; with no record and none given, commands fail',
    )
    .option(
      '--profile <name>',
      'Saved sign-in name; it never chooses a server. With a recorded local server, default means its sign-in',
      defaultProfile,
    )
    .option('--org <id>', 'Require this organization ID')
    .option('--allow-loopback-http', 'Allow synthetic HTTP on a literal loopback origin only')
    .exitOverride()
    .configureOutput({
      writeErr: () => {},
      writeOut: (text) => {
        const mode = outputMode(process.argv.includes('--json'));
        if (mode === 'json') {
          printResult(
            text === `${MALM_CLI_VERSION}\n` ? { version: MALM_CLI_VERSION } : { help: text },
            mode,
            { title: 'Help' },
          );
        } else {
          process.stdout.write(text);
        }
      },
    });

type CliContext = {
  program: Command;
  options: () => z.infer<typeof accountOptionsSchema>;
  mode: () => OutputMode;
  packageRoot: string;
};

const registerLogin = ({ program, options, mode }: CliContext) => {
  program
    .command('login')
    .description(
      'Sign in to the selected Malm API and choose an organization\n\nThe CLI uses the server’s built-in device grant. Open the displayed URL, enter the code and approve the sign-in for one organization. With --api-key-env, it reads an organization API key from that environment variable instead. A server without built-in login refuses the browser flow; use an API key. The CLI saves the verified organization and the sign-in in the operating system credential store, and renews a browser sign-in by itself.',
    )
    .option(
      '--api-key-env <name>',
      'Read the organization API key from this environment variable instead of the browser',
    )
    .action(async (raw: { apiKeyEnv?: string }) => {
      if (raw.apiKeyEnv !== undefined) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(raw.apiKeyEnv)) {
          throw new CliError({
            code: 'INVALID_ARGUMENTS',
            message: 'The environment variable name is invalid.',
            hint: 'Use a shell variable name such as MALM_API_KEY.',
            exitCode: 2,
          });
        }
        const configured = process.env[raw.apiKeyEnv];
        if (configured === undefined) {
          throw new CliError({
            code: 'INVALID_ARGUMENTS',
            message: `The ${raw.apiKeyEnv} environment variable is not set.`,
            hint: 'Export the variable with an organization API key, or choose another name with --api-key-env.',
            exitCode: 2,
          });
        }
        const key = configured.trim();
        if (!key) {
          throw new CliError({
            code: 'INVALID_ARGUMENTS',
            message: `The ${raw.apiKeyEnv} environment variable is empty.`,
            hint: 'Set it to an organization API key, or choose another name with --api-key-env.',
            exitCode: 2,
          });
        }
        const identity = await saveAccount(options(), key, raw.apiKeyEnv);
        printResult(identity, mode(), {
          title: 'Signed in to Malm with an API key',
          fields: [
            ['Signed in as', accountIdentityLine(identity)],
            ['Organization', identity.organization.name ?? identity.organization.id],
          ],
        });
        return;
      }
      const controller = new AbortController();
      const interrupt = () => {
        controller.abort();
      };
      process.once('SIGINT', interrupt);
      try {
        const identity = await loginAccount(
          options(),
          (url, code) => {
            process.stderr.write(`Open ${url} and enter code ${code}.\n`);
          },
          controller.signal,
        );
        printResult(identity, mode(), {
          title: 'Signed in to Malm',
          fields: [
            ['Signed in as', accountIdentityLine(identity)],
            ['Organization', identity.organization.name ?? identity.organization.id],
          ],
        });
      } finally {
        process.removeListener('SIGINT', interrupt);
      }
    });
};

const registerSessionCommands = ({ program, options, mode }: CliContext) => {
  program
    .command('logout')
    .description(
      'Revoke the selected sign-in and remove it from this machine\n\nA built-in sign-in is revoked with the server before the local profile is removed. If the server cannot be reached, the local profile is removed anyway and the result says the server session was not revoked. A saved API key is only removed from this machine; revoke it on the server with malm api-keys delete.',
    )
    .action(async () => {
      const result = await logoutAccount(options());
      printResult(result, mode(), {
        title: result.signed_out
          ? result.server_revocation === 'revoked'
            ? 'Signed out'
            : 'Signed out locally'
          : 'No saved sign-in',
        ...(result.server_revocation === undefined
          ? {}
          : {
              fields: [
                [
                  'Server session',
                  result.server_revocation === 'revoked'
                    ? 'Revoked'
                    : 'Not confirmed; saved sign-in removed locally',
                ] as const,
              ],
            }),
      });
    });
  program
    .command('whoami')
    .description('Verify the selected organization')
    .action(async () => {
      const identity = await whoAmI(options());
      printResult(identity, mode(), {
        title: 'Account',
        fields: [
          ['Signed in as', accountIdentityLine(identity)],
          ['Organization', identity.organization.name ?? identity.organization.id],
        ],
      });
    });
};

type LocalStatus = Awaited<ReturnType<typeof inspectSkills>>;

const configurationErrorFields = (result: LocalStatus) =>
  result.configuration.error_code && result.configuration.status === 'invalid'
    ? [
        ['Config error', result.configuration.error_code] satisfies [string, string],
        [
          'Validation',
          JSON.stringify(
            result.configuration.validation?.details?.['fields'] ??
              result.configuration.validation?.message,
          ),
        ] satisfies [string, string],
      ]
    : [];

const lastSyncText = (result: LocalStatus) => {
  if (result.last_synchronization) {
    return `Revision ${String(result.last_synchronization.revision)}; ${result.last_synchronization.matches_local_configuration ? 'configuration matches' : 'configuration changed'}; cloud not rechecked`;
  }
  return result.receipt_error ? 'Receipt unavailable' : 'No local receipt';
};

const statusFields = (result: LocalStatus) => [
  ['Skills', result.skills.status] satisfies [string, string],
  ['Configuration', `${result.configuration.status}: ${result.configuration.path}`] satisfies [
    string,
    string,
  ],
  ...configurationErrorFields(result),
  ['Last sync', lastSyncText(result)] satisfies [string, string],
  ...(result.pending_synchronization
    ? [
        [
          'Pending setup',
          result.pending_synchronization.evaluation_id ?? 'Creation outcome uncertain',
        ] satisfies [string, string],
      ]
    : []),
  ['API access', 'Not checked'] satisfies [string, string],
  ['Input bytes', 'Not rechecked'] satisfies [string, string],
  ['Execution', 'Not checked'] satisfies [string, string],
];

const statusNext = (result: LocalStatus) =>
  `${result.next}${result.account_setup && result.configuration.status === 'valid' && !result.pending_synchronization ? `\n${result.account_setup.instructions}` : ''}${result.next_action ? `\nNext: ${result.next_action.argv.map(shellArgument).join(' ')}.` : ''}${result.setup_action ? `\nAfter access is verified: ${result.setup_action.argv.map(shellArgument).join(' ')}.` : ''}`;

const registerStatus = ({ program, options, mode, packageRoot }: CliContext) => {
  program
    .command('status')
    .description('Inspect local Skills, configuration and last synchronization; no server checks')
    .option(
      '--config <file>',
      'Configuration relative to the project directory (default: eval.json)',
    )
    .option('--project-dir <directory>', 'Project directory to inspect')
    .action(async (raw: z.input<typeof managementOptionsSchema>) => {
      const query = managementOptionsSchema.parse(raw);
      const result = await inspectSkills(
        query.projectDir ?? process.cwd(),
        packageRoot,
        query.config,
        {
          ...options(),
          profile:
            program.getOptionValueSource('profile') === 'default' ? undefined : options().profile,
          allowLoopbackHttp: options().allowLoopbackHttp || undefined,
        },
      );
      printResult(result, mode(), {
        title: 'Local evaluation status',
        fields: statusFields(result),
        next: statusNext(result),
      });
    });
};

export const createCli = (packageRoot: string): Command => {
  const program = createProgram();
  const mode = () => outputMode(program.opts()['json'] === true);
  const options = () => {
    const result = accountOptionsSchema.safeParse(program.opts());
    if (!result.success) {
      throw apiClientError('OPTIONS_INVALID', 'The account options are invalid.');
    }
    return result.data;
  };
  program.action(() => {
    program.outputHelp();
  });
  const context = { program, options, mode, packageRoot };
  registerLogin(context);
  registerSessionCommands(context);
  registerStatus(context);
  registerConnectionCommands(program, options, mode);
  registerEvaluationCommands({ program, account: options, mode, packageRoot });
  registerModelUsageCommands(program, options, mode);
  registerApiKeyCommands(program, options, mode);
  registerCommands(program, packageRoot);
  return program;
};

export const commandInputError = (program: Command, error: CommanderError) => {
  const argv = ['malm'];
  let selected = program;
  for (;;) {
    const child = selected.commands.find((command) => command.name() === selected.args[0]);
    if (!child) {
      break;
    }
    argv.push(child.name());
    selected = child;
  }
  const missing = error.message.match(
    /(?:required option|missing required argument) '([^']+)'/u,
  )?.[1];
  return new CliError({
    code: 'INVALID_ARGUMENTS',
    message: missing
      ? `Missing required input: ${missing}.`
      : 'Invalid command input. Check the selected command’s usage.',
    hint: `Run ${argv.join(' ')} --help.`,
    exitCode: 2,
    details: {
      cause_code: error.code,
      ...(missing ? { missing } : {}),
      next_action: { argv: [...argv, '--help'], cwd: process.cwd() },
    },
  });
};
