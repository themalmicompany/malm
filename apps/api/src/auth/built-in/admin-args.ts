import type { ZodError } from 'zod';
import { normalizeAccountEmail } from './lockout.ts';
import { adminCommandSchema, type AdminCommand } from './admin.schema.ts';
import { AdminError } from './admin-shared.ts';

const usage = 'Usage: auth:admin <create-admin|invite|reset-link|unlock> [--flag value ...]';
const commands = new Set(['create-admin', 'invite', 'reset-link', 'unlock']);

const flagName = (token: string | undefined) => {
  if (!token?.startsWith('--') || token.length === 2) {
    throw new AdminError('INVALID_ARGUMENTS', `Unexpected argument: ${token ?? ''}. ${usage}`);
  }
  return token.slice(2);
};

const flagValue = (name: string, value: string | undefined) => {
  if (value === undefined || value.startsWith('--')) {
    throw new AdminError('MISSING_ARGUMENT', `Missing a value for --${name}. ${usage}`);
  }
  return value;
};

export const parseArgs = (argv: string[]) => {
  const [command, ...rest] = argv;
  if (!command) {
    throw new AdminError('MISSING_COMMAND', usage);
  }
  const flags = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 1) {
    const name = flagName(rest[index]);
    if (flags.has(name)) {
      throw new AdminError('INVALID_ARGUMENTS', `Flag --${name} appears more than once. ${usage}`);
    }
    flags.set(name, flagValue(name, rest[index + 1]));
    index += 1;
  }
  return { command, flags };
};

const invalidArgumentMessage = (field: string, value: string) => {
  if (field === 'email') {
    return `Not an email address: ${value}`;
  }
  return field === 'role' ? 'The role must be member or admin.' : `Invalid --${field}: ${value}`;
};

const invalidCommand = (issues: ZodError['issues'], flags: Map<string, string>) => {
  const unknown = issues.find((issue) => issue.code === 'unrecognized_keys');
  if (unknown) {
    return new AdminError(
      'INVALID_ARGUMENTS',
      `Unknown flag: --${unknown.keys.join(' --')}. ${usage}`,
    );
  }
  // Flag values are always strings, so a type issue means the flag is missing.
  const missing = issues.find((issue) => issue.code === 'invalid_type');
  if (missing) {
    return new AdminError(
      'MISSING_ARGUMENT',
      `Missing --${String(missing.path[0] ?? '')}. ${usage}`,
    );
  }
  const field = String(issues[0]?.path[0] ?? '');
  return new AdminError('INVALID_ARGUMENT', invalidArgumentMessage(field, flags.get(field) ?? ''));
};

/** Validates the parsed flags against the command's schema at the trust boundary. */
export const parseCommand = (command: string, flags: Map<string, string>): AdminCommand => {
  if (!commands.has(command)) {
    throw new AdminError('UNKNOWN_COMMAND', `Unknown command: ${command}. ${usage}`);
  }
  const raw: Record<string, unknown> = {};
  for (const [name, value] of flags) {
    raw[name] = name === 'email' ? normalizeAccountEmail(value) : value;
  }
  // `command` is the subcommand, never a flag; a --command flag is an unknown key.
  if ('command' in raw) {
    throw new AdminError('INVALID_ARGUMENTS', `Unknown flag: --command. ${usage}`);
  }
  raw['command'] = command;
  const parsed = adminCommandSchema.safeParse(raw);
  if (parsed.success) {
    return parsed.data;
  }
  throw invalidCommand(parsed.error.issues, flags);
};
