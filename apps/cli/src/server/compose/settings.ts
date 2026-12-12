import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { errorCode } from '@malm/os-compat';
import { writeFileAtomic } from '../../files.ts';
import { serverError } from '../failures.ts';
import { composeEnvSchema, type ComposeEnv } from './compose.schema.ts';
import { composeEnvFile } from './project.ts';

/** Passwords, keys and the coordinator id the first `up` generates. */
export type GeneratedSecrets = Pick<
  ComposeEnv,
  | 'MALM_POSTGRES_MIGRATOR_PASSWORD'
  | 'MALM_API_DATABASE_PASSWORD'
  | 'MALM_OPERATOR_DATABASE_PASSWORD'
  | 'MALM_CONTROLLER_DATABASE_PASSWORD'
  | 'MALM_AUTH_DATABASE_PASSWORD'
  | 'MALM_BETTER_AUTH_SECRET'
  | 'MALM_OBJECT_STORE_ACCESS_KEY_ID'
  | 'MALM_OBJECT_STORE_SECRET_ACCESS_KEY'
  | 'MALM_CONTROLLER_ID'
>;

/** Base64url is URL-safe, so a password never needs quoting in a URL or a compose file. */
const password = (): string => randomBytes(32).toString('base64url');

/**
 * Base32-style secrets long enough for the object store, in the same alphabet,
 * so no value can end an env line, expand in a shell or look like a comment.
 */
const hexSecret = (bytes: number): string => randomBytes(bytes).toString('hex');

export const generateSecrets = (): GeneratedSecrets => ({
  MALM_POSTGRES_MIGRATOR_PASSWORD: password(),
  MALM_API_DATABASE_PASSWORD: password(),
  MALM_OPERATOR_DATABASE_PASSWORD: password(),
  MALM_CONTROLLER_DATABASE_PASSWORD: password(),
  MALM_AUTH_DATABASE_PASSWORD: password(),
  MALM_BETTER_AUTH_SECRET: randomBytes(48).toString('base64url'),
  MALM_OBJECT_STORE_ACCESS_KEY_ID: hexSecret(10),
  MALM_OBJECT_STORE_SECRET_ACCESS_KEY: hexSecret(20),
  MALM_CONTROLLER_ID: randomUUID(),
});

const secretsIn = (env: ComposeEnv): GeneratedSecrets => ({
  MALM_POSTGRES_MIGRATOR_PASSWORD: env.MALM_POSTGRES_MIGRATOR_PASSWORD,
  MALM_API_DATABASE_PASSWORD: env.MALM_API_DATABASE_PASSWORD,
  MALM_OPERATOR_DATABASE_PASSWORD: env.MALM_OPERATOR_DATABASE_PASSWORD,
  MALM_CONTROLLER_DATABASE_PASSWORD: env.MALM_CONTROLLER_DATABASE_PASSWORD,
  MALM_AUTH_DATABASE_PASSWORD: env.MALM_AUTH_DATABASE_PASSWORD,
  MALM_BETTER_AUTH_SECRET: env.MALM_BETTER_AUTH_SECRET,
  MALM_OBJECT_STORE_ACCESS_KEY_ID: env.MALM_OBJECT_STORE_ACCESS_KEY_ID,
  MALM_OBJECT_STORE_SECRET_ACCESS_KEY: env.MALM_OBJECT_STORE_SECRET_ACCESS_KEY,
  MALM_CONTROLLER_ID: env.MALM_CONTROLLER_ID,
});

const invalidEnv = (detail: string) =>
  serverError(
    'SERVER_SECRETS_INVALID',
    `The local server's compose values in ${composeEnvFile()} are unreadable: ${detail}.`,
    `Restore the file from a copy, or run malm server down (it deletes the local database and object store) and then malm server up to generate new values.`,
  );

const parseEnvFile = (contents: string): Record<string, string> => {
  const entries: Record<string, string> = {};
  for (const line of contents.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    const separator = trimmed.indexOf('=');
    if (separator <= 0) {
      throw invalidEnv(`line "${trimmed}" is not KEY=value`);
    }
    entries[trimmed.slice(0, separator)] = trimmed.slice(separator + 1);
  }
  return entries;
};

const assertPrivateFile = async (): Promise<void> => {
  const info = await stat(composeEnvFile());
  if ((info.mode & 0o777) !== 0o600) {
    throw serverError(
      'SERVER_SECRETS_PERMISSIONS',
      `The local server's compose values in ${composeEnvFile()} are readable by other users.`,
      `Run chmod 600 ${composeEnvFile()}, then run the command again.`,
    );
  }
};

/** The recorded values, or undefined before the first `up` writes them. */
export const readComposeEnv = async (): Promise<ComposeEnv | undefined> => {
  let contents: string;
  try {
    contents = await readFile(composeEnvFile(), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  await assertPrivateFile();
  const parsed = composeEnvSchema.safeParse(parseEnvFile(contents));
  if (!parsed.success) {
    throw invalidEnv(
      parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; '),
    );
  }
  return parsed.data;
};

/** One line per value, owner-only, written whole so a reader never sees half a file. */
export const writeComposeEnv = async (env: ComposeEnv): Promise<void> => {
  const validated = composeEnvSchema.parse(env);
  const contents = Object.entries(validated)
    .map(([name, value]) => `${name}=${String(value)}`)
    .join('\n');
  await writeFileAtomic(composeEnvFile(), `${contents}\n`, 0o600);
};

/** Keep the generated values a running project already uses; generate the rest once. */
export const secretsFor = (existing: ComposeEnv | undefined): GeneratedSecrets =>
  existing ? secretsIn(existing) : generateSecrets();
