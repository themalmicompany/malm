import { parseJson } from '@malm/contracts';
import { createHttpClient } from '@malm/http-client';
import type { runProcess } from '../process.ts';
import type { ComposeService } from './compose.schema.ts';
import { composeServiceSchema } from './compose.schema.ts';
import { composeArgv } from './project.ts';
import { serverError } from '../failures.ts';

type Run = typeof runProcess;

/** Docker itself missing is a Docker problem; a spawn failure must not become INTERNAL_ERROR. */
const dockerUnavailable = () =>
  serverError(
    'DOCKER_UNAVAILABLE',
    'Docker did not answer.',
    'Install Docker and start it, then retry the command.',
  );

/** One Compose call, with a Docker that is not installed reported as such. */
export const composeProcess = async (run: Run, argv: string[], input?: string) => {
  try {
    return await run(argv, input === undefined ? {} : { input });
  } catch {
    throw dockerUnavailable();
  }
};

const unreadable = () =>
  serverError(
    'COMPOSE_STATUS_FAILED',
    'Docker Compose returned service data this CLI cannot read.',
    'Check that docker compose runs on this machine, then run malm server status again.',
  );

/** Compose prints one JSON array, and older releases one object per line. */
const serviceObjects = (text: string): unknown[] => {
  const trimmed = text.trim();
  if (trimmed === '') {
    return [];
  }
  const parsed: unknown = trimmed.startsWith('[')
    ? parseJson(trimmed)
    : trimmed.split('\n').map((line) => parseJson(line));
  if (!Array.isArray(parsed)) {
    throw unreadable();
  }
  return parsed;
};

/** The services of the `malm-server` compose project; empty when it is not created. */
export const listComposeServices = async (run: Run): Promise<ComposeService[]> => {
  const listed = await composeProcess(run, await composeArgv('ps', '--all', '--format', 'json'));
  if (listed.code !== 0) {
    return [];
  }
  try {
    return serviceObjects(listed.stdout).map((item) => composeServiceSchema.parse(item));
  } catch {
    throw unreadable();
  }
};

/** The API endpoint `malm server status` and `up` probe; it needs no credentials. */
export const probeApi = async (origin: string): Promise<number> => {
  const response = await createHttpClient(origin)('/v1/public/oauth-client', { timeoutMs: 5000 });
  response.body.destroy();
  return response.status;
};

/**
 * Run one command inside a started service. The command is an argument array,
 * so the stdin payload (a password, a token) never reaches an argv.
 */
export const composeExec = async (
  run: Run,
  options: { service: string; command: string[]; input?: string },
) =>
  composeProcess(
    run,
    await composeArgv('exec', '--no-TTY', options.service, ...options.command),
    options.input,
  );

export const waitForApi = async (options: {
  probe: (origin: string) => Promise<number>;
  origin: string;
  sleep: (milliseconds: number) => Promise<unknown>;
}): Promise<void> => {
  const attempts = 60;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await options.probe(options.origin);
      return;
    } catch {
      if (attempt < attempts) {
        await options.sleep(2000);
      }
    }
  }
  throw serverError(
    'COMPOSE_API_UNREACHABLE',
    `The local server's API did not answer at ${options.origin} after about two minutes.`,
    'Run malm server logs api to read what the API reported, then run malm server up again.',
  );
};
