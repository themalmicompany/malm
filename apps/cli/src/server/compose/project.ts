import { join } from 'node:path';
import { pathIsFile, serverDirectory } from '../state.ts';

/** Where `up` renders the compose project: one directory, everything the daemon reads. */
export const composeDirectory = (): string => join(serverDirectory(), 'compose');
export const composeFile = (): string => join(composeDirectory(), 'compose.yaml');
export const composeEnvFile = (): string => join(composeDirectory(), 'malm.env');
export const composeSecretKeysFile = (): string => join(composeDirectory(), 'secret-keys.json');
export const composePostgresInitDirectory = (): string => join(composeDirectory(), 'postgres-init');
export const composeDatabaseRolesFile = (): string =>
  join(composeDirectory(), 'database-roles.sql');

/**
 * The Compose project name. It is fixed so `down` finds what `up` started, and
 * specific enough that it cannot collide with a project a person wrote.
 */
export const composeProject = 'malm-server';

/** The only origin the local server publishes: loopback, on the recorded port. */
export const composeOrigin = (port: number): string => `http://127.0.0.1:${String(port)}`;

/**
 * One compose invocation, always naming the project explicitly. The values file
 * is passed only while it exists, so `down` can still stop a project whose
 * values were lost.
 */
export const composeArgv = async (...args: string[]): Promise<string[]> => [
  'docker',
  'compose',
  '--project-name',
  composeProject,
  '--project-directory',
  composeDirectory(),
  '--file',
  composeFile(),
  ...((await pathIsFile(composeEnvFile())) ? ['--env-file', composeEnvFile()] : []),
  ...args,
];
