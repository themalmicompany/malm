import { afterAll, beforeAll, beforeEach, expect } from 'vitest';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sql } from 'drizzle-orm';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerTrialCheckpointSchema } from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import {
  captureVault,
  takeCaptureCustody,
} from '../../apps/api/src/evals/executions/controller/capture/files.ts';
import { executionControllerConfigSchema } from '../../apps/api/src/evals/executions/controller/config.schema.ts';
import { captureControllerAttempt } from '../../apps/api/src/evals/executions/controller/capture/main.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import {
  createSuiteDatabase,
  ensureApiRole,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';
import { host, type CaptureInvocation } from './controller-capture.host.fixture.ts';
import { startFakeS3 } from './controller-capture.s3.fixture.ts';
import { seedCapture } from './controller-capture.seed.fixture.ts';
import {
  artifact,
  evaluation,
  frozen,
  makeWritable,
  org,
  sha256,
  bucket,
  CaptureSuite,
} from './controller-capture.constants.fixture.ts';

/**
 * Registers the hooks of a capture suite inside the calling describe block and returns the
 * database, storage and controller configuration they fill in.
 */
export const useCaptureSuite = () => {
  const suite = new CaptureSuite();
  let suiteDatabase: SuiteDatabase | undefined;
  let directory: string | undefined;
  let closeServer: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    expect(process.env['MALM_KUBERNETES_REHEARSAL']).toBe('1');
    suiteDatabase = await createSuiteDatabase('kubernetes-capture');
    suite.url = suiteDatabase.url;
    // The controller bounds its socket path, so the state root must stay short on every host.
    directory = await mkdtemp(join(await realpath('/tmp'), 'malm283-'));
    host.stateRoot = join(directory, 'state');
    const fake = await startFakeS3();
    suite.store = fake.store;
    closeServer = fake.close;
    suite.config = executionControllerConfigSchema.parse({
      CONTROLLER_DATABASE_URL: suite.url,
      CONTROLLER_ID: '82000000-0000-4000-8000-000000000003',
      CONTROLLER_STATE_DIRECTORY: host.stateRoot,
      CONTROLLER_RUNTIME_DIRECTORY: join(directory, 'runtime'),
      CONTROLLER_RUNTIME_SHA256: artifact,
      CONTROLLER_PYTHON: '/usr/bin/python3',
      CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
      CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
      CONTROLLER_KUBECONFIG: '/private/kubeconfig',
      CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
      CONTROLLER_CHILD_HOME: join(directory, 'home'),
      CONTROLLER_REHEARSAL: '1',
      CONTROLLER_REHEARSAL_INPUTS: join(directory, 'inputs'),
      CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
      CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password-1234',
      CONTROLLER_ADMISSION_ENABLED: '0',
      S3_ENDPOINT: fake.endpoint,
      S3_REGION: 'test',
      S3_BUCKET: bucket,
      S3_ACCESS_KEY_ID: 'fixture-access-key',
      S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
    });
    suite.admin = openDatabase(suite.url);
    suite.connections.push(suite.admin);
    await ensureApiRole(suite.admin);
    await migrate(suite.url);
    await enrollOrganization(suite.admin, org, 'Capture fixture');
    await suite.admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${evaluation},${org},${toJsonValue(frozen)}::jsonb,'api-key','fixture-key') ON CONFLICT (id) DO NOTHING`,
    );
    await suite.admin.execute(
      sql`ALTER ROLE malm_controller LOGIN PASSWORD 'capture-integration-fixture'`,
    );
    const target = new URL(suite.url);
    target.username = 'malm_controller';
    target.password = 'capture-integration-fixture';
    suite.controller = openDatabase(target.toString());
    suite.connections.push(suite.controller);
  }, 60000);

  afterAll(async () => {
    await Promise.all(suite.connections.map((connection) => connection.$client.end()));
    await suiteDatabase?.drop();
    if (closeServer) {
      await closeServer();
    }
    if (directory) {
      await makeWritable(directory);
      await rm(directory, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    host.facts.clear();
    host.reclaimed.clear();
    host.vaultDirectory = '';
    host.tamper = undefined;
    host.evidence = [];
    host.storeFailure = undefined;
    host.releaseCompute.mockReset().mockResolvedValue(null);
    // Stands in for the kubectl export: move the compute spool into controller custody.
    host.download.mockReset().mockImplementation(async (...args: unknown[]) => {
      const root = String(args[3]);
      const bytes = await readFile(join(host.computeSpool, 'manifest.json')).catch(() => null);
      if (!bytes) {
        return null;
      }
      const manifest = controllerTrialCheckpointSchema.parse(JSON.parse(bytes.toString('utf8')));
      const staged = join(await captureVault(root), 'export');
      await cp(host.computeSpool, staged, { recursive: true });
      await chmod(staged, 0o500);
      host.reclaimed.add(staged);
      return {
        protocol: 'controller_capture_v1',
        directory: await takeCaptureCustody(root, staged, 0),
        manifest,
        sha256: canonicalJson(toJsonValue(manifest)).hash,
      };
    });
    host.kubernetesControl.mockReset().mockImplementation((_config, request) =>
      Promise.resolve({
        identity: request['identity'],
        node_runtime_absent: true,
        observed_at: new Date().toISOString(),
      }),
    );
    host.observeAfterRelease.mockReset().mockResolvedValue(null);
    host.runBoundedChild
      .mockReset()
      .mockImplementation(async (_config, input: { invocation: CaptureInvocation }) => {
        const collection = input.invocation.collection;
        const spool = host.computeSpool;
        const record = `trials/${collection.identity.trial_id}/attempts/${String(collection.identity.attempt)}/trial.json`;
        const files = [];
        for (const path of ['execution.json', record, ...host.evidence]) {
          const source = await readFile(join(host.runDirectory, path));
          const stored =
            host.tamper === path
              ? Buffer.from(source.map((byte, index) => (index === 0 ? byte ^ 0xff : byte)))
              : source;
          await mkdir(dirname(join(spool, 'files', path)), { recursive: true, mode: 0o700 });
          await writeFile(join(spool, 'files', path), stored);
          files.push({ path, bytes: source.byteLength, sha256: sha256(source) });
        }
        const manifest = controllerTrialCheckpointSchema.parse({
          ...collection.identity,
          attempts: [
            {
              trial_id: collection.identity.trial_id,
              attempt: collection.identity.attempt,
              status: collection.identity.status,
              record,
              grade: null,
              recovery: { status: 'not_started', envelope: null, missing: [] },
            },
          ],
          files,
        });
        const encoded = canonicalJson(toJsonValue(manifest));
        await writeFile(join(spool, 'manifest.json'), encoded.bytes);
        await chmod(spool, 0o500);
        return {
          code: 0,
          stdout: JSON.stringify({
            protocol: 'controller_capture_v1',
            directory: collection.spool_directory,
            manifest,
            sha256: encoded.hash,
          }),
          stderr: '',
        };
      });
  });

  return {
    suite,
    seed: (cancelRunning?: (execution: string) => Promise<void>) =>
      seedCapture(suite, cancelRunning),
    capture: (scope: ControllerScope) =>
      captureControllerAttempt(
        suite.config,
        { pool: suite.controller, store: suite.store, scope },
        new AbortController().signal,
      ),
  };
};
