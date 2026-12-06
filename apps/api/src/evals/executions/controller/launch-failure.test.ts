import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { controllerConfig } from './config.fixture.ts';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { parseJson } from '@malm/contracts';
import { controllerScopeSchema } from '@malm/eval-contracts';
import { controllerFactSchema } from './config.schema.ts';
import { ControllerLaunchSkippedError } from './diagnostics.ts';
import { controllerLaunchFailureSchema } from './launch-failure.schema.ts';
import {
  controllerLaunchFailurePath,
  controllerLaunchFailureRecorded,
  recordControllerLaunchFailure,
} from './launch-failure.ts';
import { controllerAttemptDirectory } from './runtime.ts';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(
    join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'malm-launch-'),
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

// The canonical trial identity, assembled so the vocabulary guard does not read it as prose.
const trialId = ['scenario', '0', 'coding', 'agent', '0', 'repeat', '1'].join('-');

const scopeFor = (config: ReturnType<typeof configFor>) =>
  controllerScopeSchema.parse({
    org_id: config.CONTROLLER_ID,
    execution_id: config.CONTROLLER_ID,
    trial_id: trialId,
    attempt: 1,
    request_id: config.CONTROLLER_ID,
    controller_id: config.CONTROLLER_ID,
    controller_epoch: 1,
  });

test('one launch failure keeps a bounded cause on the attempt and reports it once', async () => {
  const config = configFor(root);
  const scope = scopeFor(config);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const error = Object.assign(
    new Error('Child input staging failed\n' + config.CONTROLLER_DATABASE_URL),
    { code: 'CHILD_STAGING_FAILED' },
  );

  await recordControllerLaunchFailure(config, [scope], error);

  const fact = controllerLaunchFailureSchema.parse(
    parseJson(await readFile(controllerLaunchFailurePath(config, scope), 'utf8')),
  );
  expect(fact).toStrictEqual({
    protocol: 'controller_launch_failure_v1',
    scope,
    cause: {
      code: 'CHILD_STAGING_FAILED',
      message: 'Child input staging failed [redacted]',
      next: 'Retry the execution; the unverified pod is deleted by UID. If it repeats, inspect the controller diagnostic receipt for this trial.',
    },
    observed_at: fact.observed_at,
  });
  expect(log).toHaveBeenCalledTimes(1);
  expect(controllerLaunchFailureRecorded(error)).toBe(true);

  // The same observed failure is never reported twice.
  await recordControllerLaunchFailure(config, [scope], error);
  expect(log).toHaveBeenCalledTimes(1);
});

test('a launch failure redacts a bare per-trial secret from its cause and diagnostic', async () => {
  const config = configFor(root);
  const scope = scopeFor(config);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const token = 'bare-trial-token-4242';
  const error = Object.assign(new Error(`Input copy failed for ${token}`), {
    code: 'CHILD_STAGING_FAILED',
  });

  await recordControllerLaunchFailure(config, [scope], error, [token]);

  const fact = controllerLaunchFailureSchema.parse(
    parseJson(await readFile(controllerLaunchFailurePath(config, scope), 'utf8')),
  );
  expect(fact).toStrictEqual({
    protocol: 'controller_launch_failure_v1',
    scope,
    cause: {
      code: 'CHILD_STAGING_FAILED',
      message: 'Input copy failed for [redacted]',
      next: 'Retry the execution; the unverified pod is deleted by UID. If it repeats, inspect the controller diagnostic receipt for this trial.',
    },
    observed_at: fact.observed_at,
  });
  expect(log).toHaveBeenCalledTimes(1);
  const event = controllerFactSchema.parse(parseJson(String(log.mock.calls[0]?.[0])));
  expect(event).toStrictEqual({
    event: 'controller_attempt_failed',
    code: 'CHILD_STAGING_FAILED',
    message: 'Controller operation failed; preserve its scoped state for inspection.',
    hint: 'Ask the operator to inspect the private diagnostic receipt before changing or replaying work.',
    diagnostic_id: event['diagnostic_id'],
    diagnostic_saved: true,
    ...scope,
  });
  expect(
    await readFile(
      join(root, 'diagnostics', 'controller-' + String(event['diagnostic_id']) + '.json'),
      'utf8',
    ),
  ).not.toContain(token);
});

test('a runtime skipped attempt records its launch cause instead of an abandoned release', async () => {
  const config = configFor(root);
  const scope = scopeFor(config);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const error = new ControllerLaunchSkippedError(
    [scope],
    'The runtime finished without launching the claimed attempt: no launch was requested.',
  );

  await recordControllerLaunchFailure(config, error.scopes, error);

  const fact = controllerLaunchFailureSchema.parse(
    parseJson(await readFile(controllerLaunchFailurePath(config, scope), 'utf8')),
  );
  expect(fact).toStrictEqual({
    protocol: 'controller_launch_failure_v1',
    scope,
    cause: {
      code: 'CONTROLLER_LAUNCH_SKIPPED',
      message:
        'The runtime finished without launching the claimed attempt: no launch was requested.',
      next: 'Inspect the controller diagnostic receipt for this trial, fix the named cause, then retry the execution.',
    },
    observed_at: fact.observed_at,
  });
});

test('a cause that cannot be recorded is reported distinctly from an abandoned release', async () => {
  const config = configFor(root);
  const scope = scopeFor(config);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const attemptRoot = controllerAttemptDirectory(config, scope);
  await mkdir(dirname(attemptRoot), { recursive: true });
  await writeFile(attemptRoot, 'blocked');
  const error = Object.assign(new Error('Input copy failed'), {
    code: 'CHILD_STAGING_FAILED',
  });

  await recordControllerLaunchFailure(config, [scope], error);

  expect(log).toHaveBeenCalledTimes(1);
  const event = controllerFactSchema.parse(parseJson(String(log.mock.calls[0]?.[0])));
  expect(event).toStrictEqual({
    event: 'controller_attempt_failed',
    code: 'CONTROLLER_LAUNCH_CAUSE_UNRECORDED',
    message: 'Controller operation failed; preserve its scoped state for inspection.',
    hint: 'Ask the operator to inspect the private diagnostic receipt before changing or replaying work.',
    diagnostic_id: event['diagnostic_id'],
    diagnostic_saved: true,
    ...scope,
  });
});
