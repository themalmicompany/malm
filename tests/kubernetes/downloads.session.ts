import { expect } from 'vitest';
import { createHash } from 'node:crypto';
import { v4 as randomUUID } from 'uuid';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { createObjectStore } from '@malm/object-storage';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type {
  controllerExecutionCheckpointSchema,
  controllerResultPageSchema,
  controllerTrialCheckpointSchema,
} from '@malm/eval-contracts';
import { gradeSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import {
  downloadRehearsalSchema,
  cliSuccessSchema,
  cliSavedSuccessSchema,
  cliProcessFailureSchema,
  readRetryAfterSchema,
  controllerNativeDownloadReceiptSchema,
} from './downloads.schema.ts';
import { savedActionReceiptSchema } from '../../apps/cli/src/api-client/evals/saved/saved.schema.ts';

export const nativeFixture = process.env['MALM_KUBERNETES_NATIVE_RERUN'] === '1';
export const savedFixture = process.env['MALM_KUBERNETES_SAVED_ACTIONS'] === '1';
export const throughputFixture = process.env['MALM_KUBERNETES_THROUGHPUT'] === '1';

export type DownloadRehearsal = z.infer<typeof downloadRehearsalSchema>;
export type ExecutionCheckpoint = z.infer<typeof controllerExecutionCheckpointSchema>;
export type TrialCheckpoint = z.infer<typeof controllerTrialCheckpointSchema>;
export type ResultPageEntry = z.infer<typeof controllerResultPageSchema>['entries'][number];

/** Mutable rehearsal state the read client and packaged CLI share across phases. */
export type RehearsalState = { readRateLimitWaits: number; cliHome: string; cliCredential: string };

export const inspectPassingNativeDownload = async (directory: string, hash: string) => {
  const receipt = controllerNativeDownloadReceiptSchema.parse(
    JSON.parse(await readFile(join(directory, '.malm-download.json'), 'utf8')),
  );
  expect(canonicalJson(toJsonValue(receipt.manifest)).hash).toBe(hash);
  for (const file of receipt.manifest.files) {
    const bytes = await readFile(join(directory, file.path));
    expect({
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }).toStrictEqual({ bytes: file.bytes, sha256: file.sha256 });
  }
  const attempt = receipt.manifest.attempts[0];
  expect.assert(attempt?.grade);
  const grade = gradeSchema.parse(
    JSON.parse(await readFile(join(directory, attempt.grade), 'utf8')),
  );
  expect(grade.basis?.task_outcome).toBe('completed');
  expect.assert(
    grade.checks.findings.length > 0 &&
      grade.checks.findings.every((finding) => finding.verdict === 'pass'),
  );
};

/** Reads the loopback-only rehearsal input, replays the migrations and creates the private output. */
export const readDownloadRehearsal = async (inputPath: string) => {
  const text = await readFile(inputPath, 'utf8');
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024 ** 2);
  const input = downloadRehearsalSchema.parse(JSON.parse(text));
  expect(input.native_rerun).toBe(nativeFixture);
  expect(input.saved_actions).toBe(savedFixture);
  for (const value of [input.database_url, input.migration_database_url, input.endpoint]) {
    const url = new URL(value);
    expect(url.hostname).toBe('127.0.0.1');
  }
  expect.assert(new URL(input.database_url).pathname.startsWith('/malm_kubernetes_'));
  expect(new URL(input.database_url).username).toBe('malm_api');
  const migrationTarget = new URL(input.migration_database_url);
  const apiTarget = new URL(input.database_url);
  expect({
    database: migrationTarget.pathname,
    port: migrationTarget.port,
    role: migrationTarget.username,
  }).toStrictEqual({ database: apiTarget.pathname, port: apiTarget.port, role: 'postgres' });
  await migrate(input.migration_database_url);
  await migrate(input.migration_database_url);
  expect.assert(input.output.startsWith(resolve('.local/kubernetes') + '/'));
  await mkdir(input.output, { mode: 0o700 });
  return input;
};

const resumedAction = (input: DownloadRehearsal) =>
  input.resume_saved_receipt ? (input.saved_judge ? 'judge' : 'grade') : 'rerun';

const resumedBaseline = (input: DownloadRehearsal) =>
  canonicalJson(
    toJsonValue(
      input.resume_saved_receipt && !input.saved_judge ? input.historical_parent : input.manifest,
    ),
  ).hash;

/** Returns the loopback port a resumed receipt was saved against, or 0 for a fresh listener. */
export const resumedPort = async (input: DownloadRehearsal) => {
  const resumeReceipt = input.resume_rerun_receipt ?? input.resume_saved_receipt;
  if (!resumeReceipt) {
    return 0;
  }
  expect(input.rerun_admission || input.saved_actions).toBe(true);
  expect.assert(resolve(resumeReceipt).startsWith(resolve('.local/kubernetes/downloads-')));
  const saved = savedActionReceiptSchema.parse(JSON.parse(await readFile(resumeReceipt, 'utf8')));
  const address = new URL(saved.origin);
  expect({
    protocol: address.protocol,
    host: address.hostname,
    org: saved.organization_id,
    evaluation: saved.evaluation_id,
    execution: saved.execution_id,
    action: saved.action,
    baseline: saved.request.baseline_sha256,
  }).toStrictEqual({
    protocol: 'http:',
    host: '127.0.0.1',
    org: input.manifest.org_id,
    evaluation: input.manifest.evaluation_id,
    execution: input.manifest.execution_id,
    action: resumedAction(input),
    baseline: resumedBaseline(input),
  });
  const port = Number(address.port);
  expect.assert(Number.isInteger(port) && port > 1024 && port < 65536);
  return port;
};

/** Sends an authenticated read and waits out one read rate-limit response before retrying. */
export const createReadRequest =
  (api: { origin: string; key: string }, state: RehearsalState) =>
  async (path: string, token: string | null = api.key) => {
    const send = () =>
      fetch(api.origin + path, {
        headers: token ? { authorization: 'Bearer ' + token } : {},
        signal: AbortSignal.timeout(15000),
      });
    const response = await send();
    if (response.status !== 429) {
      return response;
    }
    const seconds = readRetryAfterSchema.parse(response.headers.get('retry-after'));
    await response.body?.cancel();
    state.readRateLimitWaits += 1;
    await delay(seconds * 1000);
    return send();
  };

const cliTimeout = (input: DownloadRehearsal) =>
  throughputFixture ? 7200000 : input.native_rerun || input.saved_actions ? 720000 : 120000;

const usesSavedEnvelope = (args: string[]) =>
  (args[0] === 'execution' && ['grade', 'rerun', 'render', 'review'].includes(args[1] ?? '')) ||
  (args[0] === 'eval' && ['setup', 'execute'].includes(args[1] ?? ''));

const writeCliFailure = async (
  output: string,
  failure: { args: string[]; details: z.infer<typeof cliProcessFailureSchema> | undefined },
) => {
  const path = join(output, 'cli-failure-' + randomUUID() + '.json');
  await writeFile(
    path,
    JSON.stringify({
      arguments: failure.args,
      stdout: failure.details?.stdout ?? null,
      stderr: failure.details?.stderr ?? null,
    }),
    { mode: 0o600, flag: 'wx' },
  );
  return path;
};

/** Runs the packaged CLI in JSON mode against the live API and returns its parsed data. */
export const createPackagedCli =
  (origin: string, input: DownloadRehearsal, state: RehearsalState) =>
  async (args: string[], expectedExit = 0) => {
    const result = await promisify(execFile)(
      process.execPath,
      [
        resolve('apps/cli/dist/index.js'),
        '--json',
        '--api-origin',
        origin,
        '--allow-loopback-http',
        ...args,
      ],
      {
        env: {
          PATH: process.env['PATH'],
          HOME: state.cliHome,
          MALM_HOME: state.cliHome,
          MALM_API_KEY: state.cliCredential,
        },
        timeout: cliTimeout(input),
        maxBuffer: 1024 ** 2,
      },
    ).catch(async (error: unknown) => {
      const details = cliProcessFailureSchema.safeParse(error).data;
      if (expectedExit && details?.code === expectedExit && details.stdout) {
        return { stdout: details.stdout };
      }
      const path = await writeCliFailure(input.output, { args, details });
      throw new Error('Packaged CLI failed; inspect private ' + path);
    });
    return (usesSavedEnvelope(args) ? cliSavedSuccessSchema : cliSuccessSchema).parse(
      JSON.parse(result.stdout),
    ).data;
  };

/** Everything the rehearsal phases share once the live API is listening. */
export type DownloadSession = {
  input: DownloadRehearsal;
  origin: string;
  key: string;
  root: string;
  hash: string;
  ids: string[];
  state: RehearsalState;
  request: ReturnType<typeof createReadRequest>;
  cli: ReturnType<typeof createPackagedCli>;
};

/** The synthetic API key identity the rehearsal verifier resolves. */
export type ApiKeyIdentity = {
  id: string;
  subject: string;
  revoked: boolean;
  expired: boolean;
  expiration: null;
};

/** A trial-checkpoint rehearsal also owns the object store and the synthetic API keys. */
export type TrialDownloadSession = DownloadSession & {
  store: ReturnType<typeof createObjectStore>;
  identities: Map<string, ApiKeyIdentity>;
  identity: ApiKeyIdentity;
};
