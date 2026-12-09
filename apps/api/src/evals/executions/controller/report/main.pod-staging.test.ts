import { EventEmitter } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { openDatabase } from '../../../../database/connection.ts';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import { createObjectStore } from '@malm/object-storage';
import type * as ReportActions from '../actions/report.ts';
import type * as ReportCommit from '../actions/report-commit.ts';
import { commitControllerReport } from '../actions/report-commit.ts';
import { controllerExecutionActionSchema } from '@malm/eval-contracts';
import { executionControllerConfigSchema } from '../config.schema.ts';
import { runtimeHost } from '../runtime-host.fixture.ts';
import { saveControllerFact } from '../state.ts';

const host = vi.hoisted(() => ({
  readControllerActionWork: vi.fn(),
  pinnedControllerRuntime: vi.fn(),
  readControllerReportPage: vi.fn(),
  readControllerReportSummary: vi.fn(),
  handleControllerReportFailure: vi.fn(),
  prepareChildPod: vi.fn(),
  releaseChildPod: vi.fn(),
  stopChildPod: vi.fn(),
  childHostProof: vi.fn(),
  spawn: vi.fn(),
}));

/**
 * The report coordinator runs on the no-DAC host: uid 0, gid 2000, and only
 * `CAP_CHOWN`. Staging the child's inputs is a controller read of the report
 * directory, so a directory handed to uid 2000 before staging is unreadable.
 */
vi.mock('node:fs/promises', async () => {
  const { runtimeHostFileSystem } = await import('../runtime-host.fixture.ts');
  return runtimeHostFileSystem();
});
vi.mock('node:child_process', () => ({ spawn: host.spawn, execFile: vi.fn() }));
vi.mock('../runtime/child-pod.ts', () => ({
  childHostProof: host.childHostProof,
  prepareChildPod: host.prepareChildPod,
  preparePreparationPod: vi.fn(),
  assertPreparationPodUid: vi.fn(),
  stopChildPod: host.stopChildPod,
  releaseChildPod: host.releaseChildPod,
  ChildPodError: class ChildPodError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
      super(message);
      this.code = code;
      this.name = 'ChildPodError';
    }
  },
}));
vi.mock('../actions/ownership.ts', () => ({
  readControllerActionWork: host.readControllerActionWork,
}));
// Everything the report reads is stubbed; the untouched exports stay real so this
// file never spells their retired names.
vi.mock('../actions/report.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ReportActions>()),
  controllerReportKey: vi.fn(),
  handleControllerReportFailure: host.handleControllerReportFailure,
}));
vi.mock('../actions/report-pages.ts', () => ({
  acknowledgeControllerReportPage: vi.fn(),
  grantControllerReportTransfer: vi.fn(),
  readControllerReportPage: host.readControllerReportPage,
}));
vi.mock('../actions/report-commit.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ReportCommit>()),
  commitControllerReport: vi.fn(),
  grantControllerReportEvidenceTransfer: vi.fn(),
  readControllerReportSummary: host.readControllerReportSummary,
}));
vi.mock('../release.ts', () => ({ pinnedControllerRuntime: host.pinnedControllerRuntime }));

import { runControllerReport } from './main.ts';

class FakeProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn();
}

const artifact = 'a'.repeat(64);
const image = 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64);
const podUid = 'c0ffee00-0000-4000-8000-000000000010';
const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture@127.0.0.1:1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/controller/runtime',
  CONTROLLER_RUNTIME_SHA256: artifact,
  CONTROLLER_COMPUTE_IMAGE: image,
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
const pool = openDatabase(config.CONTROLLER_DATABASE_URL);
const store = createObjectStore({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  accessKeyId: config.S3_ACCESS_KEY_ID,
  secretAccessKey: config.S3_SECRET_ACCESS_KEY,
});

const scope = {
  org_id: '10000000-0000-4000-8000-000000000011',
  evaluation_id: '10000000-0000-4000-8000-000000000012',
  execution_id: '10000000-0000-4000-8000-000000000013',
  request_id: '10000000-0000-4000-8000-000000000014',
  controller_id: '10000000-0000-4000-8000-000000000015',
  action_revision: 1,
};
const action = controllerExecutionActionSchema.parse({
  protocol: 'controller_execution_action_v1',
  scope,
  phase: 'report',
  state: 'claimed',
  artifact_sha256: artifact,
  resources: {
    concurrency: 1,
    cpu_millis: 500,
    memory_mib: 768,
    disk_mib: 128,
    pids: 192,
    timeout_seconds: 0,
    model_calls: 0,
    model_tokens: 0,
  },
  lease_expires_at: new Date(Date.now() + 120000).toISOString(),
  report: {
    before_ordinal: 0,
    head: null,
    final_checkpoint: null,
    entries: 0,
    bytes: 0,
    operations: 0,
    inflight: null,
  },
});
const summary = {
  ...scope,
  protocol: 'controller_execution_checkpoint_v1',
  sequence: 1,
  status: 'unknown',
  config_sha256: 'b'.repeat(64),
  input_sha256: 'c'.repeat(64),
  preparation_sha256: null,
  selection_sha256: 'd'.repeat(64),
  progress: {
    total: 0,
    queued: 0,
    preparing: 0,
    running: 0,
    finalizing: 0,
    stopping: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    unknown: 0,
    retained: 0,
  },
  result_pages: null,
  result_entries: 0,
  redaction_checked: false,
};

let stagedDirectoryOwner: number | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  stagedDirectoryOwner = undefined;
  runtimeHost().reset();
  host.readControllerActionWork.mockResolvedValue({ controller_action: action });
  host.pinnedControllerRuntime.mockResolvedValue({ runtime: config });
  host.readControllerReportPage.mockResolvedValue(null);
  host.readControllerReportSummary.mockResolvedValue(summary);
  host.childHostProof.mockResolvedValue({});
  host.releaseChildPod.mockResolvedValue(undefined);
  host.stopChildPod.mockResolvedValue({});
  host.prepareChildPod.mockImplementation(
    (_config: unknown, input: { unit: string; directory: string }) => {
      const journal = join('/controller/children', input.unit);
      runtimeHost().seed('/controller/children', 'directory', { uid: 0, gid: 2000, mode: 0o750 });
      runtimeHost().seed(journal, 'directory', { uid: 0, gid: 2000, mode: 0o700 });
      return {
        unit: input.unit,
        entry: 'controller-report.js',
        namespace: 'malm-rehearsal',
        name: 'child-' + 'e'.repeat(32),
        uid: podUid,
        node_name: 'node-a',
        node_uid: 'c0ffee00-0000-4000-8000-000000000011',
        policy_uid: 'c0ffee00-0000-4000-8000-000000000012',
        pod_pids_limit: 192,
        intent_id: 'c0ffee00-0000-4000-8000-000000000013',
        journal,
        directory: input.directory,
      };
    },
  );
  host.spawn.mockImplementation((command: string, args: string[]) => {
    const child = new FakeProcess();
    if (command === 'tar') {
      const source = args[args.indexOf('-C') + 1] ?? '';
      setImmediate(() => {
        try {
          runtimeHost().assertStagingReadable(source);
          stagedDirectoryOwner = runtimeHost().at(source)?.uid;
          child.stdout.end(Buffer.from('entry\n'));
          child.emit('close', 0);
        } catch {
          child.stderr.end('tar: ' + source + ': Cannot open: Permission denied\n');
          child.stdout.end();
          child.emit('close', 2);
        }
      });
      return child;
    }
    if (args.includes('/opt/malm/eval/dist/controller-report.js')) {
      child.stdin.resume();
      child.stdin.on('end', () => {
        child.stdout.write('{"rendered":true}\n');
        setImmediate(() => child.emit('close', 1));
      });
      setImmediate(() => child.stdout.write('ready ' + podUid + ' ' + artifact + '\n'));
      return child;
    }
    // The staging receiver in the pod drains the archive.
    child.stdin.resume();
    child.stdin.on('finish', () => setImmediate(() => child.emit('close', 0)));
    return child;
  });
});

afterAll(async () => {
  store.close();
  await pool.$client.end();
});

test('a pod report child is staged while the controller still owns its directory', async () => {
  const failure = await runControllerReport({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  }).catch((thrown: unknown) => thrown);

  // Staging succeeded, so the run reaches the child and fails only on its exit.
  if (!(failure instanceof Error)) {
    throw new Error('The report did not fail with an error.');
  }
  expect(failure.name).not.toBe('ChildStagingError');
  expect(failure.message).toBe('Offline parent report generation failed.');
  expect(stagedDirectoryOwner).toBe(0);
  expect(host.spawn.mock.calls.some(([command]) => command === 'tar')).toBe(true);
  expect(
    host.spawn.mock.calls.some(
      ([, args]) =>
        Array.isArray(args) && args.includes('/opt/malm/eval/dist/controller-report.js'),
    ),
  ).toBe(true);
});

test('a restarted report commits its saved render without starting a new child', async () => {
  const root = join('/controller/reports', canonicalJson(toJsonValue(scope)).hash.slice(0, 32));
  await mkdir(root, { recursive: true, mode: 0o750 });
  const requested = { scope, artifact_sha256: artifact, summary };
  const html = '<html>saved</html>';
  await saveControllerFact(join(root, 'summary-requested.json'), requested);
  await saveControllerFact(join(root, 'summary-rendered.json'), {
    ...requested,
    html,
    resources: { memory_max: '1', swap_max: '0', pids_max: '1', cpu_max: '1', memory_peak: '1' },
  });
  const putJson = vi.spyOn(store, 'putJson').mockImplementation((target, value) => {
    const body = canonicalJson(toJsonValue(value));
    return Promise.resolve({ ...target, bytes: body.bytes.length, sha256: body.hash });
  });

  await runControllerReport({ config, pool, store, action, signal: new AbortController().signal });

  const manifest = {
    ...summary,
    inline_report_html: html,
    files: [
      { path: 'report.html', bytes: Buffer.byteLength(html), sha256: sha256(Buffer.from(html)) },
    ],
  };
  const body = canonicalJson(toJsonValue(manifest));
  expect(vi.mocked(commitControllerReport).mock.calls).toStrictEqual([
    [
      pool,
      scope,
      { manifest, reference: { key: undefined, sha256: body.hash, bytes: body.bytes.length } },
    ],
  ]);
  expect(putJson).toHaveBeenCalledOnce();
  expect(host.readControllerReportSummary).not.toHaveBeenCalled();
  expect(host.spawn).not.toHaveBeenCalled();
  putJson.mockRestore();
});
