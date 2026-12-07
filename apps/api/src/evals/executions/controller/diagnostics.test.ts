import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { controllerConfig } from './config.fixture.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { startMetricsServer } from '../../../observability/telemetry.ts';
import { controllerScopeSchema } from '@malm/eval-contracts';
import { parseJson, resourceIdSchema } from '@malm/contracts';
import { controllerFactSchema } from './config.schema.ts';
import {
  ControllerOperationError,
  describeControllerFailure,
  reportControllerError,
} from './diagnostics.ts';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(
    join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'malm-errors-'),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
const configFor = (directory: string) =>
  controllerConfig({
    CONTROLLER_STATE_DIRECTORY: directory,
    CONTROLLER_ID: '50000000-0000-4000-8000-000000000001',
    CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/eval',
  });

const scopeFor = (config: ReturnType<typeof configFor>) =>
  controllerScopeSchema.parse({
    org_id: config.CONTROLLER_ID,
    execution_id: config.CONTROLLER_ID,
    trial_id: 'scenario-0-coding-agent-0-repeat-1',
    attempt: 1,
    request_id: config.CONTROLLER_ID,
    controller_id: config.CONTROLLER_ID,
    controller_epoch: 2,
  });

test('unexpected failures retain private bounded causes and a correlated safe log', async () => {
  const config = configFor(root);
  const scope = scopeFor(config);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const cause = new Error('Missing manifest');
  cause.stack =
    'Missing manifest; password=unconfigured-secret\n{"access_token":"unknown-json-token"}\nhttps://user:unknown-url-password@private.invalid\nAuthorization: Basic unknown-basic-token';
  const error = new Error('Failed capture', { cause });
  error.stack = `Failed capture ${config.CONTROLLER_DATABASE_URL} fixture-db-password Bearer unknown-token ${config.S3_SECRET_ACCESS_KEY}\n${'x'.repeat(10000)}`;
  await reportControllerError(config, error, scope);
  expect(log.mock.calls).toHaveLength(1);
  const event = controllerFactSchema.parse(parseJson(String(log.mock.calls[0]?.[0])));
  const diagnosticId = resourceIdSchema.parse(event['diagnostic_id']);
  expect(event).toStrictEqual({
    event: 'controller_attempt_failed',
    code: 'CONTROLLER_OPERATION_FAILED',
    message: 'Controller operation failed; preserve its scoped state for inspection.',
    hint: 'Ask the operator to inspect the private diagnostic receipt before changing or replaying work.',
    diagnostic_id: diagnosticId,
    diagnostic_saved: true,
    ...scope,
  });
  const names = await readdir(join(root, 'diagnostics'));
  expect(names).toStrictEqual(['controller-' + diagnosticId + '.json']);
  const filename = join(root, 'diagnostics', names[0] ?? '');
  const bytes = await readFile(filename, 'utf8');
  expect(bytes).not.toMatch(
    /fixture-db-password|fixture-storage-password|unknown-token|unconfigured-secret|unknown-json-token|unknown-url-password|unknown-basic-token/u,
  );
  expect(bytes.length).toBeLessThan(20000);
  expect({
    directory: (await stat(join(root, 'diagnostics'))).mode & 0o777,
    file: (await stat(filename)).mode & 0o777,
  }).toStrictEqual({ directory: 0o700, file: 0o600 });
  const receipt = controllerFactSchema.parse(parseJson(bytes));
  expect(receipt).toStrictEqual({
    diagnostic_id: diagnosticId,
    event: 'controller_attempt_failed',
    observed_at: new Date(String(receipt['observed_at'])).toISOString(),
    controller_id: config.CONTROLLER_ID,
    scope,
    causes: [
      expect.stringMatching(/^Failed capture \[redacted\]/u),
      'Missing manifest; password=[redacted]\n{"access_token":[redacted]}\nhttps://[redacted]@private.invalid\nAuthorization: [redacted]',
    ],
  });
});

test('a launch failure keeps a stable code and one bounded control-stripped cause', () => {
  const config = configFor(root);
  const staging = Object.assign(
    new Error('Child input staging failed\n\u001b' + config.CONTROLLER_DATABASE_URL),
    { code: 'CHILD_STAGING_FAILED' },
  );
  expect(describeControllerFailure(config, staging)).toStrictEqual({
    code: 'CHILD_STAGING_FAILED',
    message: 'Child input staging failed [redacted]',
    next: 'Retry the execution; the unverified pod is deleted by UID. If it repeats, inspect the controller diagnostic receipt for this trial.',
  });
  expect(describeControllerFailure(config, new Error('x'.repeat(600))).message.length).toBe(512);
  expect(describeControllerFailure(config, new Error('unclassified'))).toStrictEqual({
    code: 'CONTROLLER_LAUNCH_FAILED',
    message: 'unclassified',
    next: 'Inspect the controller diagnostic receipt for this trial, fix the named cause, then retry the execution.',
  });
});

test('a controller operation error keeps its stable code without logging its private cause', async () => {
  const config = configFor(root);
  const scope = scopeFor(config);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const error = new ControllerOperationError(
    'PREPARATION_POD_FAILED',
    'Pod-mode preparation did not complete; stderr=private build detail',
    { cause: new Error('The owned preparation builder command failed.') },
  );
  await reportControllerError(config, error, scope, 'controller_preparation_failed');
  const event = controllerFactSchema.parse(parseJson(String(log.mock.calls[0]?.[0])));
  expect(event).toStrictEqual({
    event: 'controller_preparation_failed',
    code: 'PREPARATION_POD_FAILED',
    message: 'Controller operation failed; preserve its scoped state for inspection.',
    hint: 'Ask the operator to inspect the private diagnostic receipt before changing or replaying work.',
    diagnostic_id: event['diagnostic_id'],
    diagnostic_saved: true,
    ...scope,
  });
  expect(String(log.mock.calls[0]?.[0])).not.toContain('private build detail');
  const names = await readdir(join(root, 'diagnostics'));
  const receipt = controllerFactSchema.parse(
    parseJson(await readFile(join(root, 'diagnostics', names[0] ?? ''), 'utf8')),
  );
  expect(receipt).toStrictEqual({
    diagnostic_id: event['diagnostic_id'],
    event: 'controller_preparation_failed',
    observed_at: new Date(String(receipt['observed_at'])).toISOString(),
    controller_id: config.CONTROLLER_ID,
    code: 'PREPARATION_POD_FAILED',
    scope,
    causes: [
      expect.stringContaining('Pod-mode preparation did not complete'),
      expect.stringContaining('The owned preparation builder command failed.'),
    ],
  });
  expect(await readFile(join(root, 'diagnostics', names[0] ?? ''), 'utf8')).toContain(
    'private build detail',
  );
});

test('an occupied metrics port produces an actionable receipt and remains nonfatal', async () => {
  const metrics = await startMetricsServer(() => 'healthy 1\n', 0);
  try {
    const address = metrics.address;
    expect.assert(address && typeof address === 'object');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await startMetricsServer(() => '', address.port).catch((error: unknown) =>
      reportControllerError(configFor(root), error, undefined, 'controller_metrics_start_failed'),
    );
    expect(String(log.mock.calls[0]?.[0])).toContain('CONTROLLER_METRICS_UNAVAILABLE');
    expect(String(log.mock.calls[0]?.[0])).toContain('execution coordination continues');
    const filename = (await readdir(join(root, 'diagnostics')))[0];
    expect(await readFile(join(root, 'diagnostics', filename ?? ''), 'utf8')).toContain(
      'EADDRINUSE',
    );
    expect(await (await fetch(`http://127.0.0.1:${String(address.port)}/metrics`)).text()).toBe(
      'healthy 1\n',
    );
  } finally {
    await metrics.close();
  }
});

test('unwritable diagnostic storage reports missing evidence without exposing the failure', async () => {
  const file = join(root, 'not-a-directory');
  await writeFile(file, 'retained evidence');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await reportControllerError(configFor(file), new Error('Bearer do-not-log-this'));
  const text = String(log.mock.calls[0]?.[0]);
  expect(text).toContain('"diagnostic_saved":false');
  expect(text).toContain('Check controller state storage and permissions');
  expect(text).not.toContain('do-not-log-this');
  expect(await readFile(file, 'utf8')).toBe('retained evidence');
});

test('repeated failures share a receipt and concurrent distinct failures rotate only diagnostics', async () => {
  const config = configFor(root);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const error = new Error('Dependency unavailable');
  for (let i = 0; i < 20; i++) {
    await reportControllerError(config, error);
  }
  const first = controllerFactSchema.parse(parseJson(String(log.mock.calls[0]?.[0])));
  const original = controllerFactSchema.parse(
    parseJson(
      await readFile(
        join(
          root,
          'diagnostics',
          'controller-' + resourceIdSchema.parse(first['diagnostic_id']) + '.json',
        ),
        'utf8',
      ),
    ),
  );
  const latest = controllerFactSchema.parse(parseJson(String(log.mock.calls.at(-1)?.[0])));
  expect({
    receipts: (await readdir(join(root, 'diagnostics'))).length,
    diagnostic_id: latest['diagnostic_id'],
    occurrences: latest['occurrences'],
    first_observed_at: latest['first_observed_at'],
  }).toStrictEqual({
    receipts: 1,
    diagnostic_id: first['diagnostic_id'],
    occurrences: 20,
    first_observed_at: original['observed_at'],
  });
  const evidence = join(root, 'diagnostics', 'release-proof.json');
  await writeFile(evidence, 'canonical evidence');
  await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      reportControllerError(config, new Error(`Failure ${String(i)}`)),
    ),
  );
  const files = await readdir(join(root, 'diagnostics'));
  const sizes = await Promise.all(
    files.map(async (name) => (await stat(join(root, 'diagnostics', name))).size),
  );
  expect(files).toHaveLength(33);
  expect(sizes.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(4 * 1024 ** 2);
  expect(await readFile(evidence, 'utf8')).toBe('canonical evidence');
  expect(log.mock.calls).toHaveLength(60);
});

test('a flag such as LOCAL_PLAN_SECRETS=1 does not redact every digit in a diagnostic', () => {
  const config = { ...configFor(root), LOCAL_PLAN_SECRETS: '1' as const };
  expect(describeControllerFailure(config, new Error('main.js:16492 failed')).message).toBe(
    'main.js:16492 failed',
  );
});
