/**
 * Thin wrapper over the built `malm` CLI: one command at a time, each outcome
 * logged to the run directory. Secrets reach a child only through its
 * environment and are never written to a log or an argument.
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { isJsonObject, parseJson } from '@malm/contracts';

import {
  downloadResultSchema,
  executeResultSchema,
  failureEnvelopeSchema,
  setupResultSchema,
  statusResultSchema,
} from './suite.schema.ts';
import { localOrigin, modelProviderKeyEnv } from './suite.ts';

export type MalmLoop = {
  readonly binary: string;
  readonly home: string;
  readonly apiKey: string;
  readonly repoRoot: string;
  readonly runDirectory: string;
  readonly timeoutMs: number;
};

export type TrialIds = {
  readonly evaluation: string;
  readonly execution: string;
};

export type CommandOutcome = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

type CommandOptions = {
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
};

export const runProcess = (file: string, args: readonly string[], options: CommandOptions) =>
  new Promise<CommandOutcome>((resolve) => {
    execFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        env: options.environment,
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 0,
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
        resolve({ code, stdout, stderr });
      },
    );
  });

/** A copy of this process's environment with every suite key removed. */
const baseEnvironment = (home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  // The suite's three names, the alias it maps for the provider, and the
  // ambient account settings that would point the CLI at another server.
  delete environment['ANTHROPIC_API_KEY_DUC'];
  delete environment['ANTHROPIC_API_KEY'];
  delete environment['E2B_API_KEY'];
  delete environment['DAYTONA_API_KEY'];
  delete environment['MALM_API_KEY'];
  delete environment['MALM_API_ORIGIN'];
  return { ...environment, MALM_HOME: home, ...extra };
};

const logName = (label: string) => label.replaceAll(/[^a-z0-9-]/gu, '-');

const recordOutcome = async (
  directory: string,
  label: string,
  outcome: CommandOutcome,
): Promise<CommandOutcome> => {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const body = [
    `# ${label}`,
    `exit: ${String(outcome.code)}`,
    '## stdout',
    outcome.stdout,
    '## stderr',
    outcome.stderr,
    '',
  ].join('\n');
  await writeFile(join(directory, `${logName(label)}.log`), body, { mode: 0o600 });
  return outcome;
};

export type MalmRequest = {
  readonly label: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly useApiKey: boolean;
  readonly environment?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
};

const logsOf = (loop: MalmLoop) => join(loop.runDirectory, 'logs');

const malmCommand = async (loop: MalmLoop, request: MalmRequest): Promise<CommandOutcome> => {
  const environment = baseEnvironment(loop.home, {
    ...(request.useApiKey ? { MALM_API_KEY: loop.apiKey } : {}),
    ...(request.environment ?? {}),
  });
  const outcome = await runProcess(loop.binary, request.args, {
    cwd: request.cwd,
    environment,
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
  });
  return recordOutcome(logsOf(loop), request.label, outcome);
};

const describeFailure = (outcome: CommandOutcome): string => {
  try {
    const parsed = failureEnvelopeSchema.safeParse(parseJson(outcome.stdout));
    if (parsed.success) {
      const { code, message, hint } = parsed.data.error;
      return `${code}: ${message}${hint === undefined ? '' : ` Hint: ${hint}`}`;
    }
  } catch {
    return `exit ${String(outcome.code)}`;
  }
  return `exit ${String(outcome.code)}`;
};

const requireSuccess = (label: string, outcome: CommandOutcome): unknown => {
  if (outcome.code !== 0) {
    throw new Error(`${label} failed (${describeFailure(outcome)}). See the run logs.`);
  }
  const value = parseJson(outcome.stdout);
  if (!isJsonObject(value)) {
    throw new Error(`${label} returned no JSON result. See the run logs.`);
  }
  return value;
};

const accountArguments = (): readonly string[] => [
  '--api-origin',
  localOrigin,
  '--allow-loopback-http',
  '--json',
];

export const readApiKey = async (home: string): Promise<string> => {
  const key = (await readFile(join(home, 'server', 'api-key'), 'utf8')).trim();
  if (key === '') {
    throw new Error('The local server wrote no organization API key; see the server-up log.');
  }
  return key;
};

export const startServer = async (loop: MalmLoop): Promise<void> => {
  const outcome = await malmCommand(loop, {
    label: 'server-up',
    args: ['server', 'up'],
    cwd: loop.repoRoot,
    useApiKey: false,
  });
  if (outcome.code !== 0) {
    throw new Error(`malm server up failed (${describeFailure(outcome)}). See the run logs.`);
  }
};

export const stopServer = async (loop: MalmLoop): Promise<void> => {
  await recordOutcome(
    logsOf(loop),
    'server-down',
    await runProcess(loop.binary, ['server', 'down'], {
      cwd: loop.repoRoot,
      environment: baseEnvironment(loop.home),
    }),
  );
};

export const addModelProvider = async (loop: MalmLoop, key: string): Promise<void> => {
  const outcome = await malmCommand(loop, {
    label: 'ai-providers-add',
    args: ['ai-providers', 'add', 'anthropic', '--from-env'],
    cwd: loop.repoRoot,
    useApiKey: false,
    environment: { [modelProviderKeyEnv]: key },
  });
  if (outcome.code !== 0) {
    throw new Error(`malm ai-providers add anthropic failed (${describeFailure(outcome)}).`);
  }
};

export const setupEvaluation = async (loop: MalmLoop, directory: string): Promise<string> => {
  const outcome = await malmCommand(loop, {
    label: `eval-setup-${basename(directory)}`,
    args: [...accountArguments(), 'eval', 'setup', '--config', './eval.json'],
    cwd: directory,
    useApiKey: true,
  });
  return setupResultSchema.parse(requireSuccess('eval setup', outcome)).data.evaluation_id;
};

export const executeEvaluation = async (loop: MalmLoop, evaluation: string): Promise<string> => {
  const outcome = await malmCommand(loop, {
    label: 'eval-execute',
    args: [...accountArguments(), 'eval', 'execute', '--evaluation', evaluation],
    cwd: loop.repoRoot,
    useApiKey: true,
  });
  return executeResultSchema.parse(requireSuccess('eval execute', outcome)).data.execution
    .execution_id;
};

const executionArguments = (trial: TrialIds): readonly string[] => [
  '--evaluation',
  trial.evaluation,
  '--execution',
  trial.execution,
];

export const executionStatus = async (loop: MalmLoop, trial: TrialIds): Promise<string> => {
  const outcome = await malmCommand(loop, {
    label: 'execution-status',
    args: [...accountArguments(), 'execution', 'watch', ...executionArguments(trial), '--once'],
    cwd: loop.repoRoot,
    useApiKey: true,
    timeoutMs: 120_000,
  });
  return statusResultSchema.parse(requireSuccess('execution watch', outcome)).data.execution.status;
};

export const cancelExecution = async (loop: MalmLoop, trial: TrialIds): Promise<void> => {
  await malmCommand(loop, {
    label: 'execution-cancel',
    args: [...accountArguments(), 'execution', 'cancel', ...executionArguments(trial)],
    cwd: loop.repoRoot,
    useApiKey: true,
  });
};

/** The `--check` exit code: 0 every check passed, 2 a check failed, 3 incomplete. */
export const resultsCheck = async (loop: MalmLoop, trial: TrialIds): Promise<number> => {
  const outcome = await malmCommand(loop, {
    label: 'execution-results',
    args: [...accountArguments(), 'execution', 'results', ...executionArguments(trial), '--check'],
    cwd: loop.repoRoot,
    useApiKey: true,
  });
  return outcome.code;
};

export const downloadEvidence = async (
  loop: MalmLoop,
  trial: TrialIds,
  output: string,
): Promise<{ readonly files: number }> => {
  const outcome = await malmCommand(loop, {
    label: 'execution-download',
    args: [
      ...accountArguments(),
      'execution',
      'download',
      ...executionArguments(trial),
      '--output',
      output,
    ],
    cwd: loop.repoRoot,
    useApiKey: true,
  });
  const result = downloadResultSchema.parse(requireSuccess('execution download', outcome));
  return { files: result.data.files };
};
