import { intro, log } from '@clack/prompts';
import type { RuntimeValue } from '@malm/contracts';
import { argvActionSchema } from './presentation.schema.ts';

import { CliError, cliErrors, type ErrorValue } from './errors.ts';
export type OutputMode = 'human' | 'json';
export type ResultTone = 'error' | 'info' | 'success' | 'warning';
export type HumanResult = {
  title: string;
  fields?: Array<readonly [string, string]>;
  next: string;
  tone?: ResultTone;
};

export const outputMode = (
  jsonRequested: boolean,
  stdoutIsTty = process.stdout.isTTY,
  stdinIsTty = process.stdin.isTTY,
): OutputMode => {
  return jsonRequested || !stdoutIsTty || !stdinIsTty ? 'json' : 'human';
};

export const progressHeartbeatMessage = (stage: string, elapsedMs: number): string => {
  const seconds = Math.floor(elapsedMs / 1_000);
  const minutes = Math.floor(seconds / 60);
  return `Still working · ${stage} · ${String(minutes)}m ${String(seconds % 60)}s elapsed`;
};

/** Steps that need a person's consent (browser approval) or secret; an agent runs every other step. */
const personSteps = ['login', 'secrets add', 'secrets authorize', 'ai-providers add', 'server up'];
const globalValueOptions = new Set(['--api-origin', '--profile', '--org']);

/** The first two command words of a `malm ...` argv, past the global options. */
const commandWords = (argv: string[]) => {
  const words: string[] = [];
  for (let index = 1; index < argv.length && words.length < 2; index += 1) {
    const token = argv[index] ?? '';
    if (globalValueOptions.has(token)) {
      index += 1;
    } else if (!token.startsWith('-')) {
      words.push(token);
    }
  }
  return words.join(' ');
};

/** JSON replacer: every `next_action` says who acts, `agent` or `user`. */
const withActor = (key: string, value: unknown): unknown => {
  const action = key === 'next_action' ? argvActionSchema.safeParse(value) : undefined;
  if (!action?.success) {
    return value;
  }
  const words = commandWords(action.data.argv);
  const user = personSteps.some((step) => words === step || words.startsWith(`${step} `));
  return { ...action.data, actor: user ? 'user' : 'agent' };
};

export const printResult = (data: RuntimeValue, mode: OutputMode, human: HumanResult): void => {
  if (mode === 'json') {
    process.stdout.write(
      `${JSON.stringify({ schema_version: '2.0.0', ok: true, data, next: human.next }, withActor)}\n`,
    );
    return;
  }

  log[human.tone ?? 'success'](human.title, { output: process.stdout });
  if (human.fields?.length) {
    log.message(human.fields.map(([label, value]) => `${label.padEnd(14)} ${value}`).join('\n'), {
      output: process.stdout,
    });
  }
  if (human.next) {
    log.info(human.next, { output: process.stdout });
  }
};

export const startWorkflow = (mode: OutputMode, title: string): void => {
  if (mode === 'human') {
    intro(`malm · ${title}`, { output: process.stdout });
  }
};

/** One short phase line on stderr; stdout stays reserved for the single result. */
export const printProgress = (mode: OutputMode, message: string): void => {
  if (mode === 'human') {
    log.info(message, { output: process.stderr });
  }
};

export const shellArgument = (value: string): string => {
  return /^[A-Za-z0-9@%+:,./_-][A-Za-z0-9@%+=:,./_-]*$/.test(value)
    ? value
    : `'${value.replaceAll("'", `'\\''`)}'`;
};

export const printError = (error: Error | RuntimeValue, mode: OutputMode): void => {
  const value = error instanceof CliError ? error : cliErrors.internal();

  if (mode === 'json') {
    process.stdout.write(
      `${JSON.stringify(
        {
          schema_version: '2.0.0',
          ok: false,
          error: {
            code: value.code,
            message: value.message,
            retryable: value.retryable,
            hint: value.hint,
            ...(value.details === undefined ? {} : { details: value.details }),
          },
        },
        withActor,
      )}\n`,
    );
  } else {
    log.error(`${value.message} (${value.code})`, { output: process.stderr });
    const details = Object.entries(value.details ?? {}).filter(([key]) => key !== 'source');
    if (details.length) {
      log.message(
        details.map(([key, item]) => `${key.padEnd(16)} ${detailText(key, item)}`).join('\n'),
        {
          output: process.stderr,
        },
      );
    }
    if (value.hint) {
      log.info(value.hint, { output: process.stderr });
    }
  }
  process.exitCode = value.exitCode;
};

const detailText = (key: string, value: ErrorValue): string => {
  return typeof value === 'string' ? value : JSON.stringify(withActor(key, value), withActor);
};

export const withProgress = async <T>(
  mode: OutputMode,
  message: string,
  task: (update: (message: string) => void) => Promise<T>,
): Promise<T> => {
  if (mode === 'json' || !process.stderr.isTTY) {
    return task(() => {
      return undefined;
    });
  }

  let current = message;
  const startedAt = Date.now();
  log.info(message, { output: process.stderr });
  const heartbeat = setInterval(() => {
    log.info(progressHeartbeatMessage(current, Date.now() - startedAt), {
      output: process.stderr,
    });
  }, 60_000);
  try {
    return await task((next) => {
      if (next === current) {
        return;
      }
      current = next;
      log.info(next, { output: process.stderr });
    });
  } finally {
    clearInterval(heartbeat);
  }
};
