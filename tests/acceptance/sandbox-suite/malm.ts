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
  readonly signal?: AbortSignal;
};

export type TrialIds = {
  readonly evaluation: string;
  readonly execution: string;
};

export type CommandOutcome = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Why the binary could not start, such as ENOENT for a wrong MALM_BIN. */
  readonly spawnError: string | null;
};

type CommandOptions = {
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
};

export const runProcess = (file: string, args: readonly string[], options: CommandOptions) =>
  new Promise<CommandOutcome>((resolve) => {
    if (options.signal?.aborted === true) {
      resolve({ code: 130, stdout: '', stderr: '', spawnError: 'interrupted' });
      return;
    }
    execFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        env: options.environment,
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 0,
        maxBuffer: 64 * 1024 * 1024,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr, spawnError: null });
          return;
        }
        const code = typeof error.code === 'number' ? error.code : 1;
        const spawnError = typeof error.code === 'number' ? null : error.message;
        resolve({ code, stdout, stderr, spawnError });
      },
    );
  });

/** A copy of this process's environment with every suite key removed. */
export const baseEnvironment = (
  home: string,
  extra: NodeJS.ProcessEnv = {},
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = { ...source };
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
let commandCount = 0;

type OutcomeLog = {
  readonly label: string;
  readonly outcome: CommandOutcome;
};

const withoutAdminPassword = (text: string) =>
  text.replaceAll(/^Admin password:.*$/gmu, 'Admin password: [redacted]');

const recordOutcome = async (directory: string, log: OutcomeLog): Promise<CommandOutcome> => {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const body = [
    `# ${log.label}`,
    `exit: ${String(log.outcome.code)}`,
    ...(log.outcome.spawnError === null ? [] : ['## spawn error', log.outcome.spawnError]),
    '## stdout',
    withoutAdminPassword(log.outcome.stdout),
    '## stderr',
    withoutAdminPassword(log.outcome.stderr),
    '',
  ].join('\n');
  await writeFile(join(directory, `${logName(log.label)}.log`), body, { mode: 0o600 });
  return log.outcome;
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
    ...(loop.signal === undefined ? {} : { signal: loop.signal }),
  });
  commandCount += 1;
  return recordOutcome(logsOf(loop), {
    label: `${request.label}-${String(commandCount).padStart(3, '0')}`,
    outcome,
  });
};

const failureDetail = (stdout: string, code: number): string => {
  try {
    const parsed = failureEnvelopeSchema.safeParse(parseJson(stdout));
    if (parsed.success) {
      const { code: failureCode, message, hint } = parsed.data.error;
      return `${failureCode}: ${message}${hint === undefined ? '' : ` Hint: ${hint}`}`;
    }
  } catch {
    return `exit ${String(code)}`;
  }
  return `exit ${String(code)}`;
};

const describeFailure = (outcome: CommandOutcome): string =>
  outcome.spawnError ?? failureDetail(outcome.stdout, outcome.code);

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
    args: ['--json', 'server', 'up'],
    cwd: loop.repoRoot,
    useApiKey: false,
  });
  if (outcome.code !== 0) {
    throw new Error(`malm server up failed (${describeFailure(outcome)}). See the run logs.`);
  }
};

export const stopServer = async (loop: MalmLoop): Promise<number> => {
  const outcome = await recordOutcome(logsOf(loop), {
    label: 'server-down',
    outcome: await runProcess(loop.binary, ['server', 'down'], {
      cwd: loop.repoRoot,
      environment: baseEnvironment(loop.home),
    }),
  });
  return outcome.code;
};

export const addModelProvider = async (loop: MalmLoop, key: string): Promise<void> => {
  const outcome = await malmCommand(loop, {
    label: 'ai-providers-add',
    args: ['--json', 'ai-providers', 'add', 'anthropic', '--from-env'],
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
  // Keep the submission receipt with the run so an uncertain execute can be resumed.
  const receiptDirectory = join(loop.runDirectory, 'receipts');
  await mkdir(receiptDirectory, { recursive: true, mode: 0o700 });
  const receipt = join(receiptDirectory, `execute-${String(Date.now())}.json`);
  const outcome = await malmCommand(loop, {
    label: 'eval-execute',
    args: [
      ...accountArguments(),
      'eval',
      'execute',
      '--evaluation',
      evaluation,
      '--receipt',
      receipt,
    ],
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
  const outcome = await malmCommand(loop, {
    label: 'execution-cancel',
    args: [...accountArguments(), 'execution', 'cancel', ...executionArguments(trial)],
    cwd: loop.repoRoot,
    useApiKey: true,
  });
  requireSuccess('execution cancel', outcome);
};

/** The blocking watch waits for cleanup receipts, so results are readable when it returns. */
export const waitForSettled = async (loop: MalmLoop, trial: TrialIds): Promise<void> => {
  await malmCommand(loop, {
    label: 'execution-settle',
    args: [
      ...accountArguments(),
      'execution',
      'watch',
      ...executionArguments(trial),
      '--interval',
      '5',
      '--timeout',
      String(Math.ceil(loop.timeoutMs / 1000)),
    ],
    cwd: loop.repoRoot,
    useApiKey: true,
    timeoutMs: loop.timeoutMs + 60_000,
  });
};

export type ResultsOutcome = {
  /** 0 every check passed, 2 a check failed, 3 incomplete; anything else is a failed call. */
  readonly code: number;
  readonly failure: string | null;
};

/** A failed check exits 2 with a successful result envelope; a usage or API failure does not. */
export const readResultsOutcome = (stdout: string, code: number): ResultsOutcome => {
  let success = false;
  try {
    const value = parseJson(stdout);
    success = isJsonObject(value) && value['ok'] === true;
  } catch {
    // Not JSON: the command failed before printing a result.
  }
  const isCheckResult = success && (code === 0 || code === 2 || code === 3);
  return { code, failure: isCheckResult ? null : failureDetail(stdout, code) };
};

export const resultsCheck = async (loop: MalmLoop, trial: TrialIds): Promise<ResultsOutcome> => {
  const outcome = await malmCommand(loop, {
    label: 'execution-results',
    args: [...accountArguments(), 'execution', 'results', ...executionArguments(trial), '--check'],
    cwd: loop.repoRoot,
    useApiKey: true,
  });
  return readResultsOutcome(outcome.stdout, outcome.code);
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
