import type { z } from 'zod';
import { CliError } from '../../errors.ts';
import { serverError } from '../failures.ts';
import { serverLogsOptionsSchema } from '../server.schema.ts';
import { streamProcess } from '../process.ts';
import { composeArgv } from './project.ts';

/** The services `malm server logs` can stream; `malm server status` lists them all. */
export const composeLogServices = [
  'api',
  'controller',
  'postgresql',
  'object-store',
  'report-publisher',
] as const;

export type ComposeLogService = (typeof composeLogServices)[number];

export const composeLogService = (value: string): ComposeLogService => {
  const match = composeLogServices.find((service) => service === value);
  if (match === undefined) {
    throw new CliError({
      code: 'INVALID_ARGUMENTS',
      message: `Unknown logs target "${value}".`,
      hint: `Use one of ${composeLogServices.join(', ')}: malm server logs api.`,
      exitCode: 2,
    });
  }
  return match;
};

const logsOptionsSchema = serverLogsOptionsSchema.pick({ tail: true, follow: true });

/** `malm server logs`: attach this terminal to one service's output. */
export const serverLogs = async (
  service: ComposeLogService,
  raw: z.input<typeof logsOptionsSchema>,
  dependencies: { stream?: (argv: string[]) => Promise<number> } = {},
): Promise<void> => {
  const parsed = logsOptionsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CliError({
      code: 'INVALID_ARGUMENTS',
      message: `The logs options are invalid: ${parsed.error.issues.map((issue) => issue.message).join('; ')}.`,
      hint: 'Pass --tail <lines> with a number from 1 to 100000.',
      exitCode: 2,
    });
  }
  const options = parsed.data;
  const stream = dependencies.stream ?? streamProcess;
  const argv = await composeArgv(
    'logs',
    '--tail',
    String(options.tail),
    ...(options.follow ? ['--follow'] : []),
    service,
  );
  let code: number;
  try {
    code = await stream(argv);
  } catch {
    throw serverError(
      'DOCKER_UNAVAILABLE',
      'Docker did not answer.',
      'Install Docker and start it, then run malm server logs again.',
    );
  }
  if (code !== 0) {
    throw serverError(
      'LOGS_UNAVAILABLE',
      `Streaming ${service} logs stopped with exit code ${String(code)}.`,
      'Run malm server status to see which services are running, then retry.',
    );
  }
};
