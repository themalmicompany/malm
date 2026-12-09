import { pathToFileURL } from 'node:url';
import { APIError } from 'better-auth/api';
import { RestrictedRoleError } from '../../database/connection.ts';
import { createBuiltInAuth } from './index.ts';
import { authAdminConfigSchema, type AdminCommand } from './admin.schema.ts';
import { parseArgs, parseCommand } from './admin-args.ts';
import { createAdmin } from './admin-create.ts';
import { invite, resetLink, unlock } from './admin-commands.ts';
import { AdminError, type CommandContext } from './admin-shared.ts';

/**
 * Trusted operator entrypoint for built-in identity. It runs with the same
 * restricted `malm_auth` credential as the API, never takes a password, and
 * prints one JSON line per command. Tokens appear only on stdout; nothing here
 * logs them.
 */
export type AuthAdminResult =
  | { ok: true; output: Record<string, unknown> }
  | { ok: false; error: { code: string; message: string } };

const runCommand = (
  args: AdminCommand,
  context: CommandContext,
  password: string | undefined,
): Promise<Record<string, unknown>> => {
  switch (args.command) {
    case 'create-admin':
      return createAdmin(context, args, password);
    case 'invite':
      return invite(context, args);
    case 'reset-link':
      return resetLink(context, args);
    case 'unlock':
      return unlock(context, args);
  }
};

const readConfig = (env: NodeJS.ProcessEnv) => {
  const config = authAdminConfigSchema.safeParse(env);
  if (!config.success) {
    const missing = [...new Set(config.error.issues.map((issue) => String(issue.path[0] ?? '')))]
      .filter(Boolean)
      .sort();
    throw new AdminError('MISSING_ENV', `Set ${missing.join(', ')} to run the operator commands.`);
  }
  return config.data;
};

const apiErrorResult = (error: APIError): AuthAdminResult => ({
  ok: false,
  error: {
    code: typeof error.body?.code === 'string' ? error.body.code : 'ADMIN_FAILED',
    message: typeof error.body?.message === 'string' ? error.body.message : error.message,
  },
});

const failure = (error: unknown): AuthAdminResult => {
  if (error instanceof AdminError) {
    return { ok: false, error: { code: error.code, message: error.message } };
  }
  if (error instanceof RestrictedRoleError) {
    return { ok: false, error: { code: 'AUTH_ROLE_REQUIRED', message: error.message } };
  }
  if (error instanceof APIError) {
    return apiErrorResult(error);
  }
  // Unexpected errors can name a connection target; keep the line free of internals.
  return {
    ok: false,
    error: { code: 'ADMIN_FAILED', message: 'The operator command failed unexpectedly.' },
  };
};

/**
 * Stops reading stdin past this many characters. Far above better-auth's password maximum,
 * so the length check after the read still owns the rule and refuses an overlong input.
 */
const STDIN_PASSWORD_LIMIT = 4096;

/** The password a create-admin run reads from stdin, as one line without its newline. */
export const readStdinPassword = async (input: AsyncIterable<unknown> = process.stdin) => {
  let text = '';
  for await (const chunk of input) {
    text += String(chunk);
    if (text.length > STDIN_PASSWORD_LIMIT) {
      break;
    }
  }
  return text.replace(/\r?\n$/u, '');
};

/** Runs one operator command and returns its JSON output or a stable error. */
export const runAuthAdmin = async (
  argv: string[],
  env: NodeJS.ProcessEnv,
  readPassword: () => Promise<string> = readStdinPassword,
): Promise<AuthAdminResult> => {
  try {
    const { command, flags } = parseArgs(argv);
    const args = parseCommand(command, flags);
    const config = readConfig(env);
    const password =
      args.command === 'create-admin' && args['password-source'] === 'stdin'
        ? await readPassword()
        : undefined;

    let resetToken: string | undefined;
    const instance = await createBuiltInAuth({
      databaseUrl: config.AUTH_DATABASE_URL,
      secret: config.BETTER_AUTH_SECRET,
      baseUrl: config.BETTER_AUTH_URL,
      resetPassword: ({ token }) => {
        resetToken = token;
        return Promise.resolve();
      },
    });
    try {
      const output = await runCommand(
        args,
        {
          instance,
          baseUrl: config.BETTER_AUTH_URL,
          takeResetToken: () => {
            const token = resetToken;
            resetToken = undefined;
            return token;
          },
        },
        password,
      );
      return { ok: true, output };
    } finally {
      await instance.close();
    }
  } catch (error) {
    return failure(error);
  }
};

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const result = await runAuthAdmin(process.argv.slice(2), process.env);
  if (result.ok) {
    console.log(JSON.stringify(result.output));
  } else {
    // A stable code and message, on one line, so an operator script can branch.
    console.error(JSON.stringify(result.error));
    process.exitCode = 1;
  }
}
