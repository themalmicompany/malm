import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { PathLike } from 'node:fs';
import type * as Fs from 'node:fs/promises';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';
import { ZodError } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerCaptureCollectionSchema,
  controllerScopeSchema,
  controllerTrialCheckpointSchema,
  nativeCheckpointLimits,
} from '@malm/eval-contracts';
import { executionControllerConfigSchema } from '../config.schema.ts';
import { controllerKubectl, kubernetesControl } from '../control.ts';
import { stopComputeRuntime } from '../runtime/compute-lifecycle.ts';
import {
  computeAllocationSchema,
  computeCaptureExecSchema,
  computeStopProofSchema,
  ownedComputeResourceSchema,
} from '../runtime/compute.schema.ts';
import { readControllerFact, saveControllerFact } from '../state.ts';
import { downloadComputeCapture } from './compute-download.ts';
import { takeCaptureCustody } from './files.ts';

const { spawn, retainedOwner } = vi.hoisted(() => ({
  spawn: vi.fn(),
  retainedOwner: vi.fn<(path: PathLike) => number>(() => 0),
}));

vi.mock(import('./files.ts'), async (importOriginal) => {
  const files = await importOriginal();
  return { ...files, takeCaptureCustody: vi.fn(files.takeCaptureCustody) };
});

vi.mock('node:child_process', () => ({ spawn }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>();
  return {
    ...fs,
    lstat: async (path: PathLike) =>
      Object.assign(await fs.lstat(path), { uid: retainedOwner(path) }),
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      const realStat = file.stat.bind(file);
      return Object.assign(file, {
        stat: async () => Object.assign(await realStat(), { uid: 0 }),
      });
    },
  };
});
vi.mock('../control.ts', () => ({
  controllerKubectl: vi.fn(),
  controllerKubectlArgs: () => [],
  controllerChildEnvironment: () => ({}),
  controllerKubernetesKubeconfig: () => '/unused',
  kubernetesControl: vi.fn(),
}));
vi.mock('../runtime/compute-lifecycle.ts', () => ({ stopComputeRuntime: vi.fn() }));

const originalUid = '10000000-0000-4000-8000-000000000001';
const captureUid = '10000000-0000-4000-8000-000000000002';
const otherUid = '10000000-0000-4000-8000-000000000003';
const release = 'a'.repeat(64);
const otherRelease = 'b'.repeat(64);
const scope = controllerScopeSchema.parse({
  org_id: originalUid,
  execution_id: originalUid,
  trial_id: 'scenario-0-coding-agent-0-repeat-0',
  attempt: 1,
  request_id: originalUid,
  controller_id: originalUid,
  controller_epoch: 1,
});
const identity = controllerCaptureCollectionSchema.shape.identity.parse({
  ...scope,
  protocol: 'trial_capture_v1',
  owner_epoch: scope.controller_epoch,
  schema_version: 1,
  evaluation_id: originalUid,
  action_revision: 1,
  sequence: 1,
  status: 'failed',
  config_sha256: release,
  preparation_sha256: release,
  input_sha256: release,
  release_hash: release,
});
const record = 'trials/' + scope.trial_id + '/attempts/1/trial.json';
const files = [
  { path: 'execution.json', bytes: Buffer.from('{"execution":true}\n') },
  { path: record, bytes: Buffer.from('{"trial":true}\n') },
];
const manifest = controllerTrialCheckpointSchema.parse({
  ...identity,
  attempts: [{ trial_id: scope.trial_id, attempt: 1, status: 'failed', record, grade: null }],
  files: files.map(({ path, bytes }) => ({
    path,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  })),
});
const allocation = computeAllocationSchema.parse({
  name: 'runtime-' + '0'.repeat(32),
  namespace: 'malm-test',
  image: 'example.invalid/runtime@sha256:' + release,
  intent_id: originalUid,
  placement: {
    pod_uid: originalUid,
    claim_uid: originalUid,
    volume_uid: originalUid,
    volume_name: 'test-volume',
    node_name: 'test-node',
    node_uid: originalUid,
    artifact_sha256: release,
  },
});
const name = 'capture-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
const exec = computeCaptureExecSchema.parse({
  scope,
  placement: allocation.placement,
  exec_id: originalUid,
  uid: captureUid,
  artifact_sha256: release,
});
const runtimeProof = computeStopProofSchema.parse({
  observed_at: '2026-01-01T00:00:00Z',
  node_runtime_absent: true,
  identity: {
    name: allocation.name,
    namespace: allocation.namespace,
    uid: originalUid,
    disk_uid: allocation.placement.claim_uid,
    volume_uid: allocation.placement.volume_uid,
    volume_name: allocation.placement.volume_name,
    node_name: allocation.placement.node_name,
    node_uid: allocation.placement.node_uid,
  },
});
const stopProof = computeStopProofSchema.parse({
  ...runtimeProof,
  identity: { ...runtimeProof.identity, name, uid: captureUid },
});
const ready = (uid = captureUid, artifact = release) => Buffer.from(`ready ${uid} ${artifact}\n`);
const serialized = canonicalJson(toJsonValue(manifest));
const stream = (checkpoint = manifest) => [
  ready(),
  Buffer.from(canonicalJson(toJsonValue(checkpoint)).bytes),
  Buffer.from('\n'),
  ...files.map(({ bytes }) => bytes),
];

const setStream = (chunks: (Buffer | string)[], code = 0) => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: Readable.from(chunks),
    kill: vi.fn(),
  });
  spawn.mockImplementationOnce(() => {
    queueMicrotask(() => child.emit('close', code));
    return child;
  });
  return child;
};

/**
 * Models a kubectl exec stream: output the reader has not taken when the remote process
 * exits is lost. Without a held stdin the exporter exits as soon as its output is written,
 * while the reader is still on the first file.
 */
const setExecStream = (chunks: Buffer[]) => {
  const queue = [...chunks];
  let held = false;
  const stdin = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout: new Readable(), kill: vi.fn() });
  const exit = () => {
    queue.length = 0;
    child.stdout.push(null);
    queueMicrotask(() => child.emit('close', 0));
  };
  child.stdout._read = () => {
    const chunk = queue.shift();
    if (chunk) {
      child.stdout.push(chunk);
    }
    if (!held && queue.length === chunks.length - 3) {
      exit();
    }
  };
  stdin.on('finish', exit);
  spawn.mockImplementationOnce(
    (_command: string, _args: string[], options: { stdio: string[] }) => {
      held = options.stdio[0] === 'pipe';
      return child;
    },
  );
  return child;
};

const setPod = (uid: string) => {
  const pod = ownedComputeResourceSchema.parse({
    metadata: {
      name,
      uid,
      namespace: allocation.namespace,
      labels: { 'malm.io/runtime-intent': allocation.intent_id },
    },
  });
  vi.mocked(controllerKubectl).mockResolvedValue({ stdout: JSON.stringify(pod), stderr: '' });
};

let root: string;
beforeEach(async () => {
  vi.resetAllMocks();
  // A short root fits the 100-byte socket path limit. Resolve /tmp for O_NOFOLLOW on macOS.
  root = await realpath(await mkdtemp('/tmp/malm-246-dl-'));
  setPod(captureUid);
  vi.mocked(stopComputeRuntime).mockResolvedValue(runtimeProof);
  vi.mocked(kubernetesControl).mockResolvedValue(toJsonValue(stopProof));
});

const tree = async (directory: string): Promise<string[]> => {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .map((entry) => join(entry.parentPath, entry.name).slice(directory.length + 1))
    .sort();
};

afterEach(async () => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await chmod(join(entry.parentPath, entry.name), 0o700);
    }
  }
  await rm(root, { recursive: true, force: true });
});

const fixture = async (
  request = exec,
  expectedSha256: string | null = serialized.hash,
  expectedIdentity = identity,
) => {
  const config = executionControllerConfigSchema.parse({
    CONTROLLER_DATABASE_URL: 'postgresql://example.invalid/test',
    CONTROLLER_ID: scope.controller_id,
    CONTROLLER_STATE_DIRECTORY: root,
    CONTROLLER_RUNTIME_DIRECTORY: '/unused',
    CONTROLLER_RUNTIME_SHA256: release,
    CONTROLLER_PYTHON: '/unused',
    CONTROLLER_CHILD_HOME: '/unused',
    CONTROLLER_CHILD_TOKEN_FILE: '/unused',
    CONTROLLER_LOCAL_INSTALL: '1',
    CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
    CONTROLLER_COMPUTE_IMAGE: 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64),
    CONTROLLER_REGISTRY_ENDPOINT: 'https://registry.example',
    CONTROLLER_REGISTRY_CA_FILE: '/unused',
    CONTROLLER_REGISTRY_CERT_FILE: '/unused',
    CONTROLLER_REGISTRY_KEY_FILE: '/unused',
    CONTROLLER_ADMISSION_ENABLED: '0',
    CONTROLLER_PROTECTED_ADDRESSES: ['10.0.0.1'],
    CONTROLLER_MODEL_BASE_URL: 'https://10.0.0.1:8080',
    CONTROLLER_MODEL_CA_FILE: '/unused',
    S3_ENDPOINT: 'https://example.invalid',
    S3_ACCESS_KEY_ID: 'unused',
    S3_SECRET_ACCESS_KEY: 'unused',
  });
  const journal = join(root, 'compute', allocation.name, 'captures', name);
  await mkdir(journal, { recursive: true });
  await saveControllerFact(
    join(journal, 'exec-requested.json'),
    computeCaptureExecSchema.parse(request),
  );
  const vault = join(root, 'capture');
  const sealed = join(vault, 'sealed');
  const signal = new AbortController().signal;
  return {
    config,
    journal,
    vault,
    sealed,
    signal,
    download: (abort = signal) =>
      downloadComputeCapture(
        config,
        allocation,
        expectedIdentity,
        root,
        abort,
        expectedSha256 ?? undefined,
      ),
    result: {
      protocol: 'controller_capture_v1',
      directory: sealed,
      manifest,
      sha256: serialized.hash,
    },
  };
};

type Fixture = Awaited<ReturnType<typeof fixture>>;

const expectSealed = async ({ sealed }: Fixture) => {
  expect(await tree(sealed)).toStrictEqual([
    'files',
    'files/execution.json',
    'files/trials',
    'files/trials/' + scope.trial_id,
    'files/trials/' + scope.trial_id + '/attempts',
    'files/trials/' + scope.trial_id + '/attempts/1',
    'files/' + record,
    'manifest.json',
  ]);
  expect(await readFile(join(sealed, 'manifest.json'))).toStrictEqual(
    Buffer.from(serialized.bytes),
  );
  for (const { path, bytes } of files) {
    expect(await readFile(join(sealed, 'files', path))).toStrictEqual(bytes);
  }
  expect((await stat(sealed)).mode & 0o777).toBe(0o500);
};

// Publishing renames a read-only directory, which fails for an unprivileged user on macOS.
test.skipIf(process.platform !== 'linux')(
  'stages the exact sealed file tree and journals the capture stop proof',
  async () => {
    const capture = await fixture();
    const greeting = ready();
    const child = setStream([
      greeting.subarray(0, 4),
      Buffer.concat([greeting.subarray(4), ...stream().slice(1)]),
    ]);
    expect(await capture.download()).toStrictEqual(capture.result);
    await expectSealed(capture);
    expect(await readdir(capture.vault)).toStrictEqual(['sealed']);
    expect(
      await readControllerFact(
        join(capture.journal, 'capture-stopped.json'),
        computeStopProofSchema,
      ),
    ).toStrictEqual(stopProof);
    expect(spawn.mock.calls).toStrictEqual([
      [
        capture.config.CONTROLLER_KUBECTL,
        [
          '-n',
          allocation.namespace,
          'exec',
          '-i',
          'pod/' + name,
          '-c',
          'runtime',
          '--',
          '/usr/local/bin/node',
          '/opt/malm/eval/dist/trial-capture.js',
          '--compute-export',
          scope.trial_id,
          String(scope.attempt),
        ],
        { env: {}, stdio: ['pipe', 'pipe', 'ignore'], signal: capture.signal },
      ],
    ]);
    expect(child.kill.mock.calls).toStrictEqual([['SIGTERM']]);
  },
);

test('accepts a confirmed missing checkpoint without publishing', async () => {
  const capture = await fixture();
  setStream([ready(), Buffer.from('checkpoint missing\n')]);
  expect(await capture.download()).toStrictEqual(null);
  expect(await readdir(capture.vault)).toStrictEqual([]);
  expect(await readdir(capture.journal)).toStrictEqual(['exec-requested.json']);
});

type Refusal = {
  case: string;
  error: string | typeof SyntaxError | typeof ZodError | RegExp;
  expectedIdentity?: typeof identity;
  request?: typeof exec;
  setup?: (capture: Fixture) => void | Promise<void>;
  vaultEntries?: string[];
  linuxOnly?: boolean;
  expectedSha256?: string | null;
  hasStopFact?: boolean;
};

const originalCaptureError = 'Compute export requires the original capture pod and release.';
const wrongStreamIdentity = 'Compute export stream belongs to another pod or release.';
const streamSetup =
  (chunks: (Buffer | string)[], code = 0) =>
  () => {
    setStream(chunks, code);
  };

const refusals: Refusal[] = [
  {
    case: 'foreign journal scope',
    error: originalCaptureError,
    request: { ...exec, scope: { ...scope, org_id: otherUid } },
  },
  {
    case: 'foreign journal placement',
    error: originalCaptureError,
    request: { ...exec, placement: { ...exec.placement, node_uid: otherUid } },
  },
  {
    case: 'foreign journal artifact',
    error: originalCaptureError,
    request: { ...exec, artifact_sha256: otherRelease },
  },
  {
    case: 'replacement pod from kubectl lookup',
    error: 'Compute export pod identity changed.',
    setup: () => {
      setPod(otherUid);
      setStream(stream());
    },
  },
  {
    case: 'foreign pod in the greeting',
    error: wrongStreamIdentity,
    setup: streamSetup([ready(otherUid), ...stream().slice(1)]),
  },
  {
    case: 'foreign release in the greeting',
    error: wrongStreamIdentity,
    setup: streamSetup([ready(captureUid, otherRelease), ...stream().slice(1)]),
  },
  {
    case: 'string stdout chunk',
    error: 'Compute export stream is not binary.',
    setup: streamSetup([ready().toString(), ...stream().slice(1)]),
  },
  {
    case: 'greeting over its allowance',
    error: 'Compute export header exceeds its allowance.',
    setup: streamSetup([Buffer.alloc(129, 97), Buffer.from('\n'), ...stream().slice(1)]),
  },
  {
    case: 'manifest over its allowance',
    error: 'Compute export header exceeds its allowance.',
    setup: streamSetup([ready(), Buffer.alloc(nativeCheckpointLimits.metadata + 1, 97)]),
  },
  {
    case: 'EOF before the manifest',
    error: 'Compute export ended before its manifest.',
    setup: streamSetup([ready()]),
  },
  {
    case: 'unconfirmed checkpoint absence',
    error: 'Compute checkpoint absence was not confirmed.',
    setup: streamSetup([ready(), Buffer.from('checkpoint missing\n')], 1),
  },
  ...[
    [Buffer.from('checkpoint missing\nextra')],
    [Buffer.from('checkpoint missing\n'), Buffer.from('extra')],
  ].map((chunks) => ({
    case: 'trailing bytes after checkpoint missing in ' + String(chunks.length) + ' chunk(s)',
    error: 'Compute checkpoint absence was not confirmed.',
    setup: streamSetup([ready(), ...chunks]),
  })),
  {
    case: 'manifest for a different release than the capture request',
    expectedIdentity: { ...identity, release_hash: otherRelease },
    expectedSha256: null,
    error: 'Compute export manifest differs from the acknowledged scope.',
    setup: streamSetup(
      stream(controllerTrialCheckpointSchema.parse({ ...manifest, release_hash: otherRelease })),
    ),
  },
  {
    case: 'repeated ordinary inventory entries',
    expectedSha256: null,
    error: /Checkpoint inventory must be unique and include every declared record\./u,
    setup: streamSetup(stream({ ...manifest, files: [...manifest.files, ...manifest.files] })),
  },
  {
    case: 'malformed manifest JSON',
    error: SyntaxError,
    setup: streamSetup([ready(), Buffer.from('{\n')]),
  },
  {
    case: 'manifest with an invalid schema version',
    error: ZodError,
    setup: streamSetup([
      ready(),
      Buffer.from(canonicalJson(toJsonValue({ ...manifest, schema_version: 2 })).bytes),
      Buffer.from('\n'),
    ]),
  },
  {
    case: 'noncanonical manifest JSON',
    error: 'Compute export manifest differs from the acknowledged scope.',
    setup: streamSetup([ready(), Buffer.from(' '), ...stream().slice(1)]),
  },
  {
    case: 'manifest checksum mismatch',
    expectedSha256: otherRelease,
    error: 'Compute export manifest differs from the acknowledged scope.',
    setup: streamSetup(stream()),
  },
  {
    case: 'manifest outside the acknowledged scope',
    expectedSha256: null,
    error: 'Compute export manifest differs from the acknowledged scope.',
    setup: streamSetup(
      stream(controllerTrialCheckpointSchema.parse({ ...manifest, org_id: otherUid })),
    ),
  },
  {
    case: 'EOF inside the final checkpoint file',
    error: 'Compute export ended inside a checkpoint file.',
    setup: streamSetup([...stream().slice(0, -1), Buffer.from('{')]),
  },
  {
    case: 'checkpoint file with the wrong digest',
    error: 'Compute checkpoint bytes differ from the sealed inventory.',
    setup: streamSetup([...stream().slice(0, -1), Buffer.from('{"trial":null}\n')]),
  },
  {
    case: 'extra bytes after the inventory',
    error: 'Compute export did not end at its sealed inventory.',
    setup: streamSetup([...stream(), Buffer.from('extra')]),
  },
  {
    case: 'nonzero exit after the inventory',
    error: 'Compute export did not end at its sealed inventory.',
    setup: streamSetup(stream(), 1),
  },
  {
    case: 'stop proof for a different pod',
    linuxOnly: true,
    hasStopFact: true,
    error: 'Capture stop proof differs from the exported pod.',
    setup: async ({ journal }) => {
      setStream(stream());
      await saveControllerFact(
        join(journal, 'capture-stopped.json'),
        computeStopProofSchema.parse({
          ...stopProof,
          identity: { ...stopProof.identity, uid: otherUid },
        }),
      );
    },
    vaultEntries: ['sealed'],
  },
  {
    case: 'regular file at the retained checkpoint path',
    error: 'Retained compute checkpoint is outside controller custody.',
    setup: async ({ vault, sealed }) => {
      await mkdir(vault, { mode: 0o700 });
      await writeFile(sealed, 'ordinary metadata', { mode: 0o400 });
    },
    vaultEntries: ['sealed'],
  },
  {
    case: 'retained checkpoint with a non-root owner',
    error: 'Retained compute checkpoint is outside controller custody.',
    setup: async ({ sealed }) => {
      await mkdir(sealed, { recursive: true, mode: 0o700 });
      await chmod(sealed, 0o500);
      retainedOwner.mockImplementation((path) => (path === sealed ? 1001 : 0));
    },
    vaultEntries: ['sealed'],
  },
  {
    case: 'retained writable checkpoint',
    error: 'Retained compute checkpoint is outside controller custody.',
    setup: ({ sealed }) => mkdir(sealed, { recursive: true, mode: 0o700 }).then(() => undefined),
    vaultEntries: ['sealed'],
  },
  {
    case: 'retained oversized manifest',
    error: 'Retained compute checkpoint exceeds its manifest allowance.',
    setup: async ({ sealed }) => {
      await mkdir(sealed, { recursive: true, mode: 0o700 });
      await writeFile(
        join(sealed, 'manifest.json'),
        Buffer.alloc(nativeCheckpointLimits.metadata + 1),
      );
      await chmod(sealed, 0o500);
    },
    vaultEntries: ['sealed'],
  },
  {
    case: 'retained file with the wrong digest',
    hasStopFact: true,
    error: 'Retained compute checkpoint differs from its sealed inventory.',
    linuxOnly: true,
    setup: async (capture) => {
      setStream(stream());
      await capture.download();
      const path = join(capture.sealed, 'files', record);
      await chmod(path, 0o600);
      await writeFile(path, '{"trial":null}\n');
      await chmod(path, 0o400);
    },
    vaultEntries: ['sealed'],
  },
];

describe.each([
  { group: 'stream and journal', linuxOnly: false },
  { group: 'sealed custody on Linux', linuxOnly: true },
])('$group', ({ linuxOnly }) => {
  test
    .skipIf(linuxOnly && process.platform !== 'linux')
    .each(refusals.filter((row) => Boolean(row.linuxOnly) === linuxOnly))(
    'refuses $case',
    async ({
      error,
      request,
      setup,
      vaultEntries,
      expectedSha256,
      expectedIdentity,
      hasStopFact,
    }) => {
      const capture = await fixture(request, expectedSha256, expectedIdentity);
      await setup?.(capture);
      if (request) {
        setStream(stream());
      }
      await expect(capture.download()).rejects.toThrow(
        typeof error === 'string' ? new Error(error) : error,
      );
      expect((await readdir(root)).sort()).toStrictEqual(
        request ? ['compute'] : ['capture', 'compute'],
      );
      if (!request) {
        expect(await readdir(capture.vault)).toStrictEqual(vaultEntries ?? []);
      }
      expect((await readdir(capture.journal)).sort()).toStrictEqual(
        hasStopFact ? ['capture-stopped.json', 'exec-requested.json'] : ['exec-requested.json'],
      );
    },
  );
});

test.skipIf(process.platform !== 'darwin' || process.getuid?.() === 0)(
  'reports cleanup failure and retains the incoming spool after custody fails on unprivileged macOS',
  async () => {
    const capture = await fixture();
    const child = setStream(stream());
    vi.mocked(takeCaptureCustody).mockRejectedValueOnce(new Error('test custody failure'));

    await expect(capture.download()).rejects.toMatchObject({ code: 'EACCES' });
    const [staged] = await readdir(capture.vault);
    assert(staged);
    expect(staged).toMatch(/^\.incoming-/u);
    expect(await readdir(capture.vault)).toStrictEqual([staged]);
    expect(vi.mocked(takeCaptureCustody).mock.calls).toStrictEqual([
      [root, join(capture.vault, staged), 0],
    ]);
    expect(await readFile(join(capture.vault, staged, 'files', 'execution.json'))).toStrictEqual(
      files[0]?.bytes,
    );
    expect(child.kill.mock.calls).toStrictEqual([['SIGTERM']]);
    expect(await readdir(capture.journal)).toStrictEqual(['exec-requested.json']);
    expect(kubernetesControl).not.toHaveBeenCalled();
  },
);

test('rejects a pre-aborted signal before spawn or journal reads', async () => {
  const capture = await fixture();
  const reason = new Error('test abort');
  await rm(join(capture.journal, 'exec-requested.json'));
  await expect(capture.download(AbortSignal.abort(reason))).rejects.toBe(reason);
  expect(spawn).not.toHaveBeenCalled();
  expect(stopComputeRuntime).not.toHaveBeenCalled();
  expect(await readdir(root)).toStrictEqual(['compute']);
});

test('cleans up a partial file when the export iterator fails midstream', async () => {
  const capture = await fixture();
  const failure = new Error('test export iterator failure');
  const events = new EventEmitter();
  const child = Object.assign(events, {
    stdin: new PassThrough(),
    kill: vi.fn(() => events.emit('close', null)),
  });
  spawn.mockImplementationOnce(() =>
    Object.assign(child, {
      stdout: (async function* () {
        yield* stream().slice(0, -1);
        yield Buffer.from('{');
        const [staged] = await readdir(capture.vault);
        assert(staged);
        expect(await readFile(join(capture.vault, staged, 'files', record), 'utf8')).toBe('{');
        throw failure;
      })(),
    }),
  );

  await expect(capture.download()).rejects.toBe(failure);
  expect(child.kill.mock.calls).toStrictEqual([['SIGTERM']]);
  expect(await readdir(capture.vault)).toStrictEqual([]);
  expect(await readdir(capture.journal)).toStrictEqual(['exec-requested.json']);
  expect(kubernetesControl).not.toHaveBeenCalled();
});

test('retries an interrupted download with the same journal and a fresh spool', async () => {
  const capture = await fixture();
  const interrupted = setStream([...stream().slice(0, -1), Buffer.from('{')]);
  await expect(capture.download()).rejects.toThrow(
    new Error('Compute export ended inside a checkpoint file.'),
  );
  expect(interrupted.kill.mock.calls).toStrictEqual([['SIGTERM']]);
  expect(await readdir(capture.vault)).toStrictEqual([]);
  expect(await readdir(capture.journal)).toStrictEqual(['exec-requested.json']);

  setStream([ready(), Buffer.from('checkpoint missing\n')]);
  expect(await capture.download()).toStrictEqual(null);
  expect(await readdir(capture.vault)).toStrictEqual([]);
  expect(await readdir(capture.journal)).toStrictEqual(['exec-requested.json']);
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(kubernetesControl).not.toHaveBeenCalled();
});

// Publishing renames a read-only directory, which fails for an unprivileged user on macOS.
test.skipIf(process.platform !== 'linux')(
  'keeps the exporter running until the whole export is read',
  async () => {
    const capture = await fixture();
    const child = setExecStream(stream());
    expect(await capture.download()).toStrictEqual(capture.result);
    await expectSealed(capture);
    expect(child.stdin.writableFinished).toBe(true);
  },
);

// Custody and retained reads rely on Linux directory semantics and /proc/self/fd.
test.skipIf(process.platform !== 'linux')(
  'reuses a verified sealed checkpoint and its stop fact without another export',
  async () => {
    const capture = await fixture();
    setStream(stream());
    expect(await capture.download()).toStrictEqual(capture.result);
    expect(await capture.download()).toStrictEqual(capture.result);
    await expectSealed(capture);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(controllerKubectl).toHaveBeenCalledTimes(1);
    expect(kubernetesControl).toHaveBeenCalledTimes(1);
  },
);

test.skipIf(process.platform !== 'linux')(
  'finishes a failed stop on retry from the retained checkpoint',
  async () => {
    const capture = await fixture();
    setStream(stream());
    const reason = new Error('test stop interrupted');
    vi.mocked(kubernetesControl).mockRejectedValueOnce(reason);
    await expect(capture.download()).rejects.toBe(reason);
    expect(await readdir(capture.vault)).toStrictEqual(['sealed']);
    expect(await readdir(capture.journal)).toStrictEqual(['exec-requested.json']);

    expect(await capture.download()).toStrictEqual(capture.result);
    expect(
      await readControllerFact(
        join(capture.journal, 'capture-stopped.json'),
        computeStopProofSchema,
      ),
    ).toStrictEqual(stopProof);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(controllerKubectl).toHaveBeenCalledTimes(1);
    expect(kubernetesControl).toHaveBeenCalledTimes(2);
  },
);
