import { describe, expect, test, vi } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { mkdtemp } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { sql } from 'drizzle-orm';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionActionSchema,
  controllerPreparationResources,
  controllerPreparationStopSchema,
  controllerPreparationExitSchema,
} from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { failControllerPreparation } from '../../apps/api/src/evals/executions/controller/actions/preparation.ts';
import { runControllerPreparation } from '../../apps/api/src/evals/executions/controller/preparation/main.ts';
import { executionControllerConfigSchema } from '../../apps/api/src/evals/executions/controller/config.schema.ts';
import { createObjectStore } from '@malm/object-storage';

import { useControllerDatabase, url, admin, controller } from './controller-ownership.fixture.ts';
import {
  committedCandidate,
  preparationCommitFixture,
} from './controller-ownership-preparation.fixture.ts';

/**
 * The controller entrypoint runs its own recovery decision, but its Kubernetes,
 * registry and durable-fact boundaries are mocked here so the real
 * ownership transactions run against PostgreSQL. Only the recovery tests use
 * these modules; the rest of this suite imports packages that never reach them.
 */
const preparationBoundaries = vi.hoisted(() => ({
  optionalFact: vi.fn(),
  saveFact: vi.fn(),
  pinnedRuntime: vi.fn(),
  verifyRuntime: vi.fn(),
  runChild: vi.fn(),
  recoverPod: vi.fn(),
  credentials: vi.fn(),
  validateArchive: vi.fn(),
}));
vi.mock('../../apps/api/src/evals/executions/controller/state.ts', () => ({
  optionalControllerFact: preparationBoundaries.optionalFact,
  saveControllerFact: preparationBoundaries.saveFact,
  readControllerFact: vi.fn(),
}));
vi.mock('../../apps/api/src/evals/executions/controller/release.ts', () => ({
  pinnedControllerRuntime: preparationBoundaries.pinnedRuntime,
  verifyControllerRuntime: preparationBoundaries.verifyRuntime,
}));
vi.mock('../../apps/api/src/evals/executions/controller/runtime/child.ts', () => ({
  runBoundedChild: preparationBoundaries.runChild,
  runControllerRegistry: (runtime: unknown, invocation: object, signal: AbortSignal): unknown =>
    preparationBoundaries.runChild(runtime, { entry: 'registry.py', invocation }, signal),
}));
vi.mock('../../apps/api/src/evals/executions/controller/runtime/child-pod.ts', () => ({
  recoverPreparationPod: preparationBoundaries.recoverPod,
}));
vi.mock('../../apps/api/src/evals/executions/controller/preparation/builder.ts', () => ({
  registryCredentials: () => ({}),
  runBuilderPreparation: (runtime: unknown, request: object, signal: AbortSignal): unknown =>
    preparationBoundaries.runChild(
      runtime,
      { request, invocation: { operation: 'prepare' } },
      signal,
    ),
  readBuilderExport: (): unknown => preparationBoundaries.optionalFact('builder-export.json'),
  validateBuilderArchive: preparationBoundaries.validateArchive,
}));
vi.mock('../../apps/api/src/evals/executions/controller/credentials.ts', () => ({
  controllerTargetCredentials: preparationBoundaries.credentials,
}));

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: preparation recovery',
  () => {
    useControllerDatabase();

    const preparationRecoveryConfig = (state: string) =>
      executionControllerConfigSchema.parse({
        CONTROLLER_STATE_DIRECTORY: state,
        CONTROLLER_ID: randomUUID(),
        CONTROLLER_DATABASE_URL: url,
        CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
        CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
        CONTROLLER_COMPUTE_IMAGE: 'registry.example/malm/eval/compute@sha256:' + 'c'.repeat(64),
        CONTROLLER_PREPARATION_NAMESPACE: 'malm-preparation',
        CONTROLLER_PREPARATION_COORDINATOR: 'malm-preparation-coordinator',
        CONTROLLER_KUBE_API_EGRESS: '["172.18.0.0/16:6443"]',
        CONTROLLER_PYTHON: '/usr/bin/python3',
        CONTROLLER_KUBECONFIG: '/private/kubeconfig',
        CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
        CONTROLLER_CHILD_HOME: '/private/home',
        CONTROLLER_REHEARSAL: '1',
        CONTROLLER_REHEARSAL_INPUTS: '/private/inputs',
        CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
        CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
        CONTROLLER_ADMISSION_ENABLED: '0',
        S3_ENDPOINT: 'http://127.0.0.1:8333',
        S3_REGION: 'test',
        S3_BUCKET: 'test',
        S3_ACCESS_KEY_ID: 'fixture-access-key',
        S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
      });

    const preparationRecoveryAction = (
      fixture: Awaited<ReturnType<typeof preparationCommitFixture>>,
    ) =>
      controllerExecutionActionSchema.parse({
        protocol: 'controller_execution_action_v1',
        scope: fixture.scope,
        phase: 'preparation',
        state: 'requested',
        artifact_sha256: fixture.artifact,
        request_sha256: fixture.requestSha256,
        resources: controllerPreparationResources,
        lease_expires_at: new Date(Date.now() + 120000).toISOString(),
      });

    const recordedPreparationFacts = (
      fixture: Awaited<ReturnType<typeof preparationCommitFixture>>,
      {
        exit,
        preparedImage = false,
        transferred = false,
      }: { exit: { code: number | null } | null; preparedImage?: boolean; transferred?: boolean },
    ) => {
      const facts = new Map<string, unknown>();
      facts.set('launch-requested.json', {
        scope: fixture.scope,
        artifact_sha256: fixture.artifact,
      });
      if (exit) {
        facts.set('prepare-exit.json', exit);
      }
      facts.set('observed.json', {
        outcome: 'prepared',
        preparation: fixture.saved.preparation,
      });
      if (transferred) {
        facts.set('builder-export.json', {
          coordinator_uid: fixture.podHost.uid,
          builder_uid: randomUUID(),
          preparation: fixture.saved.preparation,
          inventory: {
            archive: {
              sha256: 'f'.repeat(64),
              bytes: 1024,
              path: 'candidate-build-a1/candidate.tar',
            },
            evidence: [
              {
                sha256: 'f'.repeat(64),
                bytes: 1024,
                path: 'candidate-build-a1/probes/verified',
              },
            ],
          },
        });
      }
      if (preparedImage) {
        facts.set('prepared-image.json', fixture.saved);
      }
      preparationBoundaries.optionalFact.mockImplementation((path: string) =>
        Promise.resolve(facts.get(basename(path)) ?? null),
      );
      // Emulate saveControllerFact's immutable fact: an identical re-save is a no-op.
      preparationBoundaries.saveFact.mockImplementation((path: string, value: object) => {
        const name = basename(path);
        const existing = facts.get(name);
        if (
          existing !== undefined &&
          canonicalJson(toJsonValue(existing)).hash !== canonicalJson(toJsonValue(value)).hash
        ) {
          return Promise.reject(
            new Error('Controller fact conflicts with its original durable value.'),
          );
        }
        facts.set(name, value);
        return Promise.resolve();
      });
      return facts;
    };

    test('a restarted controller commits its recorded pod preparation after slow verification', async () => {
      const fixture = await preparationCommitFixture();
      const state = await mkdtemp(join('/tmp', 'malm-rc-'));
      const controllerConfig = preparationRecoveryConfig(state);
      const facts = recordedPreparationFacts(fixture, {
        exit: { code: 0 },
        preparedImage: true,
        transferred: true,
      });
      preparationBoundaries.pinnedRuntime.mockResolvedValue({
        runtime: controllerConfig,
        manifest: { files: {} },
      });
      preparationBoundaries.recoverPod.mockResolvedValue({
        created: true,
        host: { ...fixture.podHost, observed_at: new Date(Date.now() - 61_000).toISOString() },
      });
      preparationBoundaries.runChild.mockImplementationOnce(() => {
        preparationBoundaries.recoverPod.mockResolvedValue({
          created: true,
          host: fixture.podHost,
        });
        return Promise.resolve({ code: 0, stdout: JSON.stringify(fixture.registry), stderr: '' });
      });

      await runControllerPreparation({
        config: controllerConfig,
        pool: controller,
        store: createObjectStore({
          endpoint: 'http://127.0.0.1:8333',
          region: 'test',
          accessKeyId: 'fixture-access-key',
          secretAccessKey: 'fixture-storage-password',
        }),
        action: preparationRecoveryAction(fixture),
        signal: new AbortController().signal,
      });

      // A crash after the image was published leaves an identical fact in place.
      const reSave = preparationBoundaries.saveFact.mock.calls.filter(
        ([path]) => basename(String(path)) === 'prepared-image.json',
      );
      expect(reSave).toHaveLength(1);
      expect(reSave[0]?.[1]).toStrictEqual(fixture.saved);
      expect(facts.get('prepared-image.json')).toStrictEqual(fixture.saved);
      // Verification is idempotent; replay never uploads the export again.
      expect(preparationBoundaries.runChild).toHaveBeenCalledTimes(1);
      expect(preparationBoundaries.recoverPod).toHaveBeenCalledTimes(2);
      expect(preparationBoundaries.runChild.mock.calls[0]?.[1]).toMatchObject({
        entry: 'registry.py',
        invocation: { operation: 'verify' },
      });
      // The archived export is validated against the recovered coordinator pod UID.
      expect(preparationBoundaries.validateArchive).toHaveBeenCalledTimes(1);
      expect(preparationBoundaries.validateArchive.mock.calls[0]?.[1]).toMatchObject({
        coordinatorUid: fixture.podHost.uid,
      });

      const row = (
        await admin.execute(
          sql`SELECT s.preparation,s.prepared_image,s.action AS controller_action,e.status FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${fixture.scope.org_id} AND e.id=${fixture.scope.execution_id}`,
        )
      ).rows[0];
      expect(row?.['preparation']).toStrictEqual(committedCandidate(fixture));
      expect(row?.['prepared_image']).toStrictEqual(fixture.saved);
      const committedAction = controllerExecutionActionSchema.parse(row?.['controller_action']);
      expect(committedAction.phase).toBe('trials');
      expect(committedAction.state).toBe('finished');
      expect(committedAction.stop_proof).toStrictEqual(fixture.podProof());
      expect(row?.['status']).toBe('preparing');

      // The committed row short-circuits the next tick before any further work.
      preparationBoundaries.pinnedRuntime.mockClear();
      preparationBoundaries.recoverPod.mockClear();
      preparationBoundaries.runChild.mockClear();
      preparationBoundaries.saveFact.mockClear();
      await runControllerPreparation({
        config: controllerConfig,
        pool: controller,
        store: createObjectStore({
          endpoint: 'http://127.0.0.1:8333',
          region: 'test',
          accessKeyId: 'fixture-access-key',
          secretAccessKey: 'fixture-storage-password',
        }),
        action: preparationRecoveryAction(fixture),
        signal: new AbortController().signal,
      });
      expect(preparationBoundaries.pinnedRuntime).not.toHaveBeenCalled();
      expect(preparationBoundaries.recoverPod).not.toHaveBeenCalled();
      expect(preparationBoundaries.runChild).not.toHaveBeenCalled();
      expect(preparationBoundaries.saveFact).not.toHaveBeenCalled();
    });

    test('a restarted controller closes an execution cancelled during pod recovery without publishing', async () => {
      const fixture = await preparationCommitFixture();
      const state = await mkdtemp(join('/tmp', 'malm-rc-'));
      const controllerConfig = preparationRecoveryConfig(state);
      const facts = recordedPreparationFacts(fixture, { exit: { code: 0 } });
      const action = preparationRecoveryAction(fixture);
      // The finished action must retain the stored grant, not the action a
      // restart builds from its own clock.
      const requested = controllerExecutionActionSchema.parse(
        (
          await admin.execute(
            sql`SELECT s.action AS controller_action FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${fixture.scope.org_id} AND e.id=${fixture.scope.execution_id}`,
          )
        ).rows[0]?.['controller_action'],
      );
      expect(requested.state).toBe('requested');
      expect(requested.request_sha256).toBe(fixture.requestSha256);
      preparationBoundaries.pinnedRuntime.mockResolvedValue({
        runtime: controllerConfig,
        manifest: { files: {} },
      });
      preparationBoundaries.recoverPod.mockImplementationOnce(async () => {
        await admin.execute(
          sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp() WHERE org_id=${fixture.scope.org_id} AND id=${fixture.scope.execution_id}`,
        );
        await expect(failControllerPreparation(controller, fixture.scope)).rejects.toMatchObject({
          code: 'EXECUTION_PREPARATION_STOP_UNCERTAIN',
        });
        await expect(
          failControllerPreparation(controller, fixture.scope, {
            stopped: controllerPreparationStopSchema.parse({
              ...fixture.podProof(),
              host: { ...fixture.podHost, namespace: 'malm-other' },
            }),
            expected: fixture.expected,
          }),
        ).rejects.toMatchObject({ code: 'EXECUTION_PREPARATION_STOP_UNCERTAIN' });
        return { created: true, host: fixture.podHost };
      });
      preparationBoundaries.runChild.mockResolvedValue({
        code: 0,
        stdout: JSON.stringify(fixture.registry) + '\n',
        stderr: '',
      });

      await runControllerPreparation({
        config: controllerConfig,
        pool: controller,
        store: createObjectStore({
          endpoint: 'http://127.0.0.1:8333',
          region: 'test',
          accessKeyId: 'fixture-access-key',
          secretAccessKey: 'fixture-storage-password',
        }),
        action,
        signal: new AbortController().signal,
      });

      // The recorded UID closes as cancelled without verifying or publishing.
      expect(preparationBoundaries.runChild).not.toHaveBeenCalled();
      expect(facts.has('prepared-image.json')).toBe(false);
      const row = (
        await admin.execute(
          sql`SELECT s.preparation,s.prepared_image,s.action AS controller_action,e.status FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${fixture.scope.org_id} AND e.id=${fixture.scope.execution_id}`,
        )
      ).rows[0];
      expect(row?.['preparation']).toBeNull();
      expect(row?.['prepared_image']).toBeNull();
      expect(row?.['status']).toBe('cancelled');
      // The existing cancellation transaction records the UID proof and terminal stop.
      expect(row?.['controller_action']).toStrictEqual({
        ...requested,
        state: 'finished',
        failure: 'preparation_cancelled',
        stop_proof: {
          protocol: 'controller_preparation_stop_v1',
          scope: fixture.scope,
          host: fixture.podHost,
          preparation: {
            schema_version: 1,
            preparation_sha256: fixture.preparationSha256,
            exit_code: 0,
            refusal_code: 'PREPARATION_POD_RECOVERED',
            message:
              'Recovered pod-mode preparation: the recorded coordinator pod was deleted by UID and no clean controller-captured result and verified export were retained.',
          },
        },
      });
      const attempts = await admin.execute(
        sql`SELECT status FROM malm.attempts WHERE org_id=${fixture.scope.org_id} AND execution_id=${fixture.scope.execution_id}`,
      );
      expect(attempts.rows).toStrictEqual([{ status: 'cancelled' }]);
    });

    test('a restarted controller without its recorded exit refuses with no prepared row', async () => {
      const fixture = await preparationCommitFixture();
      const state = await mkdtemp(join('/tmp', 'malm-rc-'));
      const controllerConfig = preparationRecoveryConfig(state);
      recordedPreparationFacts(fixture, { exit: null, preparedImage: false });
      preparationBoundaries.pinnedRuntime.mockResolvedValue({
        runtime: controllerConfig,
        manifest: { files: {} },
      });
      preparationBoundaries.recoverPod.mockResolvedValue({
        created: true,
        host: fixture.podHost,
      });
      preparationBoundaries.runChild.mockClear();

      await runControllerPreparation({
        config: controllerConfig,
        pool: controller,
        store: createObjectStore({
          endpoint: 'http://127.0.0.1:8333',
          region: 'test',
          accessKeyId: 'fixture-access-key',
          secretAccessKey: 'fixture-storage-password',
        }),
        action: preparationRecoveryAction(fixture),
        signal: new AbortController().signal,
      });

      const row = (
        await admin.execute(
          sql`SELECT s.preparation,s.prepared_image,s.action AS controller_action,e.status FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${fixture.scope.org_id} AND e.id=${fixture.scope.execution_id}`,
        )
      ).rows[0];
      expect(row?.['preparation']).toBeNull();
      expect(row?.['prepared_image']).toBeNull();
      expect(row?.['controller_action']).toMatchObject({
        phase: 'preparation',
        state: 'finished',
        failure: 'preparation_failed',
      });
      expect(row?.['status']).toBe('failed');
      expect(preparationBoundaries.runChild).not.toHaveBeenCalled();
    });
  },
);

test('keeps the preparation exit receipt to its recorded exit code', () => {
  expect(controllerPreparationExitSchema.parse({ code: 1 })).toStrictEqual({ code: 1 });
  expect(
    controllerPreparationExitSchema.safeParse({ code: 0, observed_at: '2026-11-21T00:00:00.000Z' })
      .success,
  ).toBe(false);
});
