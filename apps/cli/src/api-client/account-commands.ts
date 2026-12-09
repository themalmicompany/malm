import type { Command } from 'commander';
import type { z } from 'zod';
import type { accountOptionsSchema } from './account.schema.ts';
import {
  accountIdentityLine,
  loginAccount,
  logoutAccount,
  saveAccount,
  whoAmI,
} from './account.ts';
import { CliError } from '../errors.ts';
import { printResult, type OutputMode } from '../presentation.ts';

type AccountOptions = () => z.infer<typeof accountOptionsSchema>;

/** The organization API key in the named environment variable, or a usage error. */
const environmentKey = (name: string) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
    throw new CliError({
      code: 'INVALID_ARGUMENTS',
      message: 'The environment variable name is invalid.',
      hint: 'Use a shell variable name such as MALM_API_KEY.',
      exitCode: 2,
    });
  }
  const configured = process.env[name];
  if (configured === undefined) {
    throw new CliError({
      code: 'INVALID_ARGUMENTS',
      message: `The ${name} environment variable is not set.`,
      hint: 'Export the variable with an organization API key, or choose another name with --api-key-env.',
      exitCode: 2,
    });
  }
  const key = configured.trim();
  if (!key) {
    throw new CliError({
      code: 'INVALID_ARGUMENTS',
      message: `The ${name} environment variable is empty.`,
      hint: 'Set it to an organization API key, or choose another name with --api-key-env.',
      exitCode: 2,
    });
  }
  return key;
};

const identityFields = (identity: Awaited<ReturnType<typeof whoAmI>>) => [
  ['Signed in as', accountIdentityLine(identity)] as const,
  ['Organization', identity.organization.name ?? identity.organization.id] as const,
];

const browserLogin = async (options: AccountOptions, mode: () => OutputMode) => {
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
      fields: identityFields(identity),
      next: 'Run malm eval setup --init in an evaluation project.',
    });
  } finally {
    process.removeListener('SIGINT', interrupt);
  }
};

const logoutTitle = (result: Awaited<ReturnType<typeof logoutAccount>>) => {
  if (!result.signed_out) {
    return 'No saved sign-in';
  }
  return result.server_revocation === 'revoked' ? 'Signed out' : 'Signed out locally';
};

export const registerAccountCommands = (
  program: Command,
  options: AccountOptions,
  mode: () => OutputMode,
) => {
  program
    .command('login')
    .description(
      'Sign in to the selected Malm API and choose an organization\n\nThe CLI uses the server’s built-in device grant. Open the displayed URL, enter the code and approve the sign-in for one organization. With --api-key-env, it reads an organization API key from that environment variable instead. A server without built-in login refuses the browser flow; use an API key. The CLI saves the verified organization and the sign-in in the operating system credential store, and renews a browser sign-in by itself. On the local server, login only checks the API key file malm server up saved; with --api-key-env and --api-origin it replaces that file.',
    )
    .option(
      '--api-key-env <name>',
      'Read the organization API key from this environment variable instead of the browser',
    )
    .action(async (raw: { apiKeyEnv?: string }) => {
      if (raw.apiKeyEnv === undefined) {
        await browserLogin(options, mode);
        return;
      }
      const identity = await saveAccount(options(), environmentKey(raw.apiKeyEnv), raw.apiKeyEnv);
      printResult(identity, mode(), {
        title: 'Signed in to Malm with an API key',
        fields: identityFields(identity),
        next: 'Run malm eval setup --init in an evaluation project.',
      });
    });
  program
    .command('logout')
    .description(
      'Revoke the selected sign-in and remove it from this machine\n\nA built-in sign-in is revoked with the server before the local profile is removed. If the server cannot be reached, the local profile is removed anyway and the result says the server session was not revoked. A saved API key is only removed from this machine; revoke it on the server with malm api-keys delete. On the local server, logout deletes the API key file; malm server up saves a new one.',
    )
    .action(async () => {
      const result = await logoutAccount(options());
      printResult(result, mode(), {
        title: logoutTitle(result),
        next: 'Run malm login to sign in again.',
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
        fields: identityFields(identity),
        next: 'Run malm eval list to see this organization’s evaluations.',
      });
    });
};
