import { beforeEach, expect, test, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import type * as NodeFiles from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type * as NodeChildProcess from 'node:child_process';
import { errorCode, exitCode } from '@malm/os-compat';
import {
  inputManifestSchema,
  portablePreparationResultSchema,
  preparedEvalCandidateSchema,
  preparationLocalSourceBytesLimit,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { executionControllerConfigSchema } from '../config.schema.ts';
import { archiveReceiptSchema } from './preparation.schema.ts';
import { preparationBuilderSchema } from '../runtime/child.schema.ts';

const host = vi.hoisted(() => ({
  execFile: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  return { ...actual, execFile: host.execFile };
});
vi.mock('../control.ts', () => ({
  controllerKubectlArgs: () => [],
  controllerChildEnvironment: () => ({}),
}));
vi.mock('../runtime/child.ts', () => ({ runControllerRegistry: vi.fn() }));
vi.mock('../runtime/child-pod.ts', () => ({
  ChildPodError: class ChildPodError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.name = 'ChildPodError';
      this.code = code;
    }
  },
  preparationBuilderJournal: vi.fn(),
  preparePreparationPod: vi.fn(),
  verifyPreparationBuilder: vi.fn(),
}));

/** The real controller fact store and probe checks require root ownership, which
 * a test user cannot create. Stubbing only the reported uid (exactly as
 * `state.test.ts` does) keeps every other read real; probe files take a
 * configurable uid so the not-root-owned refusal stays reachable too. */
const probeOwnership = vi.hoisted(() => ({ uid: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const files = await importOriginal<typeof NodeFiles>();
  return {
    ...files,
    open: async (
      path: Parameters<typeof NodeFiles.open>[0],
      flags: Parameters<typeof NodeFiles.open>[1],
      mode: Parameters<typeof NodeFiles.open>[2],
    ) => {
      const handle = await files.open(path, flags, mode);
      const inspect = handle.stat.bind(handle);
      return Object.assign(handle, {
        stat: async () => {
          const info = await inspect();
          // Facts are controller-owned (root); probe evidence uses the configured uid.
          const uid = String(path).includes('/probes/') ? probeOwnership.uid : 0;
          return Object.assign(info, { uid });
        },
      });
    },
  };
});

import {
  bindSealedInputManifest,
  builderBaseCommand,
  builderLocalSourceCommand,
  builderRuntimeCommand,
  builderRuntimeScript,
  candidateMatchesRequest,
  readStagedLocalSource,
  requirePluginRequest,
  runBuilderCommand,
  validateBuilderArchive,
} from './builder.ts';
import { runControllerRegistry } from '../runtime/child.ts';
import { preparationBuilderJournal } from '../runtime/child-pod.ts';

const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture@127.0.0.1:1/malm',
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

test('the builder entry exits 125 when its manifest is missing and 126 when it mismatches', () => {
  const directory = mkdtempSync(join(tmpdir(), 'malm-builder-'));
  try {
    const manifestPath = join(directory, 'build-manifest.json');
    const entrypoint = join(directory, 'preparation-builder.js');
    const sha = 'a'.repeat(64);

    // Missing manifest: the script fails closed with 125 before any checksum
    // command runs.
    const missingCommand = builderRuntimeScript({
      manifestPath,
      entrypoint,
      runtimeSha256: sha,
      requestBytes: 0,
    });
    const missing = spawnSync('/bin/sh', missingCommand.slice(1), { encoding: 'utf8' });
    expect(missing.status).toBe(125);

    // A present manifest whose checksum differs exits 126. The builder uses GNU
    // sha256sum, so provide a portable shim that computes the digest with Node.
    writeFileSync(manifestPath, 'fixture manifest');
    const bin = join(directory, 'bin');
    mkdirSync(bin);
    const shim = [
      '#!/usr/bin/env node',
      "const { createHash } = require('crypto');",
      "const { readFileSync } = require('fs');",
      'const path = process.argv[2];',
      "console.log(createHash('sha256').update(readFileSync(path)).digest('hex') + '  ' + path);",
      '',
    ].join('\n');
    writeFileSync(join(bin, 'sha256sum'), shim, { mode: 0o755 });
    const wrongCommand = builderRuntimeScript({
      manifestPath,
      entrypoint,
      runtimeSha256: sha,
      requestBytes: 0,
    });
    const wrong = spawnSync('/bin/sh', wrongCommand.slice(1), {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
    });
    expect(wrong.status).toBe(126);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Run a command through `runBuilderCommand` and capture the remote shell it builds. */
const captureBuilderShell = async (command: string[]) => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  let script = '';
  let shellArgs: string[] = [];
  host.execFile.mockImplementation(
    (
      _file: unknown,
      args: string[],
      _options: unknown,
      callback: (error: unknown, stdout: string, stderr?: string) => void,
    ) => {
      // The remote command is always `-- /bin/sh -c <uid script> sh <uid> <command...>`.
      const separator = args.indexOf('--');
      script = args[separator + 3] ?? '';
      shellArgs = args.slice(separator + 4);
      callback(null, '');
      return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
    },
  );
  await runBuilderCommand(config, pod, command, 'ignored', 30000, new AbortController().signal);
  return { script, shellArgs, uid: pod.uid };
};

test('the staging and producer exec scripts both refuse when the pod UID differs', async () => {
  const staging = builderBaseCommand(1024);
  const producer = builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2);
  for (const command of [staging, producer]) {
    const { script, shellArgs } = await captureBuilderShell(command);
    const refused = spawnSync('/bin/sh', ['-c', script, ...shellArgs], {
      encoding: 'utf8',
      env: { ...process.env, MALM_RUNTIME_POD_UID: 'someone-else' },
    });
    expect(refused.status).toBe(126);
  }
});

test('the base receiver forks its reader and proves the exact byte count', async () => {
  const { shellArgs } = await captureBuilderShell(builderBaseCommand(52428800));

  expect(shellArgs).toStrictEqual([
    'sh',
    'uid-123',
    '/bin/sh',
    '-c',
    [
      'set -eu',
      'umask 077',
      'set -C',
      'cat > /builder/base.tar.gz',
      'actual="$(wc -c < /builder/base.tar.gz)"',
      'test "$actual" = "$1" || { echo "expected $1 bytes, received $actual" >&2; exit 124; }',
    ].join('\n'),
    'base',
    '52428800',
  ]);
});

test('the producer receiver forks its reader, then runs the entry on the verified request', async () => {
  const { shellArgs } = await captureBuilderShell(
    builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2048),
  );

  expect(shellArgs).toStrictEqual([
    'sh',
    'uid-123',
    '/bin/sh',
    '-c',
    [
      'set -eu',
      'test -r /opt/malm/eval/build-manifest.json || { echo "the preparation builder image lacks the sealed Malm runtime manifest" >&2; exit 125; }',
      'actual="$(sha256sum /opt/malm/eval/build-manifest.json)"',
      'test "${actual%% *}" = "$1" || { echo "the preparation builder runtime manifest checksum differs" >&2; exit 126; }',
      'cat > /builder/request.json',
      'received="$(wc -c < /builder/request.json)"',
      'test "$received" = "$2" || { echo "expected $2 bytes, received $received" >&2; exit 123; }',
      'exec node /opt/malm/eval/dist/preparation-builder.js < /builder/request.json',
    ].join('\n'),
    'prepare',
    config.CONTROLLER_RUNTIME_SHA256,
    '2048',
  ]);
});

test('the builder exec runs the command when the pod UID matches', async () => {
  const { script, shellArgs, uid } = await captureBuilderShell(['true']);
  const accepted = spawnSync('/bin/sh', ['-c', script, ...shellArgs], {
    encoding: 'utf8',
    env: { ...process.env, MALM_RUNTIME_POD_UID: uid },
  });
  expect(accepted.status).toBe(0);
});

test('a builder image without the runtime manifest surfaces a stable failure code', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  host.execFile.mockImplementation(
    (
      _file: unknown,
      _args: string[],
      _options: unknown,
      callback: (error: unknown, stdout: string, stderr?: string) => void,
    ) => {
      callback(Object.assign(new Error('command failed'), { code: 125 }), '');
      return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
    },
  );
  const error = await runBuilderCommand(
    config,
    pod,
    builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
    JSON.stringify({}),
    30000,
    new AbortController().signal,
  ).catch((reason: unknown) => reason);
  expect(error).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_BUILDER_RUNTIME_MISSING',
  });
});

test('a builder killed with exit 137 surfaces a stable out-of-memory code and a next step', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  host.execFile.mockImplementation(
    (
      _file: unknown,
      _args: string[],
      _options: unknown,
      callback: (error: unknown, stdout: string, stderr?: string) => void,
    ) => {
      callback(Object.assign(new Error('command failed'), { code: 137 }), '');
      return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
    },
  );
  const error = await runBuilderCommand(
    config,
    pod,
    builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
    JSON.stringify({}),
    30000,
    new AbortController().signal,
  ).catch((reason: unknown) => reason);
  expect(error).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_OUT_OF_MEMORY',
    message:
      'The preparation builder was killed (exit 137), most likely for running out of memory while installing the package. Retry setup; if it repeats, the package needs more memory than the builder is given, so ask the Malm operator to raise the preparation memory.',
  });
});

test('a builder exit 137 from a disk eviction surfaces a stable disk code, not out of memory', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  const evicted = {
    metadata: { uid: 'uid-123' },
    status: {
      phase: 'Failed',
      reason: 'Evicted',
      message: 'Pod ephemeral local storage usage exceeds the total limit of containers 4Gi. ',
    },
  };
  const calls: string[][] = [];
  host.execFile.mockImplementation(
    (
      _file: unknown,
      args: string[],
      _options: unknown,
      callback: (error: unknown, stdout: unknown, stderr?: string) => void,
    ) => {
      calls.push(args.slice(0, 4));
      if (args.includes('get')) {
        // Mocked execFile has no promisify.custom, so promisify resolves this second argument.
        callback(null, { stdout: JSON.stringify(evicted), stderr: '' });
      } else {
        callback(Object.assign(new Error('command failed'), { code: 137 }), '');
      }
      return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
    },
  );
  const error = await runBuilderCommand(
    config,
    pod,
    builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
    JSON.stringify({}),
    30000,
    new AbortController().signal,
  ).catch((reason: unknown) => reason);
  expect(error).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_DISK_EXHAUSTED',
    message:
      'The preparation builder was evicted for using more than its disk allowance while building the image. Retry setup; if it repeats, the package needs more disk than the builder is given, so ask the Malm operator to raise the preparation disk.',
  });
  expect(calls).toStrictEqual([
    ['-n', 'malm-builder', 'exec', '-i'],
    ['-n', 'malm-builder', 'get', 'pod'],
  ]);
});

test('any other builder exit keeps its exit and bounded stderr detail', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  host.execFile.mockImplementation(
    (
      _file: unknown,
      _args: string[],
      _options: unknown,
      callback: (error: unknown, stdout: string, stderr?: string) => void,
    ) => {
      callback(
        Object.assign(new Error('command failed'), { code: 1 }),
        '',
        `${'x'.repeat(2000)}\n\u001b[31mbuilder stderr tail`,
      );
      return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
    },
  );
  const error = await runBuilderCommand(
    config,
    pod,
    builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
    JSON.stringify({}),
    30000,
    new AbortController().signal,
  ).catch((reason: unknown) => reason);
  const message = error instanceof Error ? error.message : '';
  expect(message).toMatch(
    /^The owned preparation builder command failed\. \(exit 1\): [\s\S]*builder stderr tail$/u,
  );
  expect(message).not.toContain('\u001b');
  expect(message.length).toBeLessThan(2200);
  expect(exitCode(error)).toBe(1);
  // The raw exec error is never the cause: its message embeds the unstripped stderr.
  expect(error instanceof Error ? error.cause : undefined).toBeUndefined();
});

/** A builder stdin that fails the way a closed remote pipe does. */
const closedStdin = () =>
  new Writable({
    write(_chunk, _encoding, done) {
      done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    },
  });

const failBuilderWith = async (stderr: string) => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  host.execFile.mockImplementation(
    (
      _file: unknown,
      _args: string[],
      _options: unknown,
      callback: (error: unknown, stdout: string, stderr?: string) => void,
    ) => {
      callback(Object.assign(new Error('command failed'), { code: 1 }), '', stderr);
      return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
    },
  );
  return runBuilderCommand(
    config,
    pod,
    builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
    JSON.stringify({}),
    30000,
    new AbortController().signal,
  ).catch((reason: unknown) => reason);
};

test('a builder refusal with a public code reaches the user with its own code and message', async () => {
  const message =
    'Expected a raw 64-bit Linux ELF executable (starts with 0x7f ELF), got a script.';
  // The real builder prefixes the message with its code; kubectl appends its own trailer.
  const error = await failBuilderWith(
    JSON.stringify({
      error: 'PREPARATION_LOCAL_SOURCE_INVALID',
      message: `PREPARATION_LOCAL_SOURCE_INVALID: ${message}`,
    }) + '\ncommand terminated with exit code 1\n',
  );
  expect(error).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    message,
  });
});

test.each([
  ['an unknown code', JSON.stringify({ error: 'PREPARATION_FAILED', message: 'internal detail' })],
  ['unstructured stderr', 'Error: secret internal detail'],
])('%s from the builder stays a generic failure', async (_name, stderr) => {
  const error = await failBuilderWith(stderr);
  expect(error).not.toMatchObject({ name: 'ChildPodError' });
  expect(error instanceof Error ? error.message : '').toMatch(
    /^The owned preparation builder command failed\. \(exit 1\)/u,
  );
});

test('a builder exit while the base is still streaming keeps its exit and stderr', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  host.execFile.mockImplementation(
    (
      _file: unknown,
      _args: string[],
      _options: unknown,
      callback: (error: unknown, stdout: string, stderr?: string) => void,
    ) => {
      setImmediate(() => {
        callback(
          Object.assign(new Error('Command failed'), { code: 126 }),
          '',
          'the preparation builder pod UID differs',
        );
      });
      return { stdin: closedStdin(), kill: vi.fn() };
    },
  );
  const input = new PassThrough();
  const pending = runBuilderCommand(
    config,
    pod,
    builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
    input,
    30000,
    new AbortController().signal,
  );
  input.write('the sealed runtime base');
  const error = await pending.catch((reason: unknown) => reason);
  expect(exitCode(error)).toBe(126);
  expect(error instanceof Error ? error.message : '').toBe(
    'The owned preparation builder command failed. (exit 126): the preparation builder pod UID differs',
  );
});

test('a stream failure after a clean builder exit is the reported failure', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  host.execFile.mockImplementation(
    (
      _file: unknown,
      _args: string[],
      _options: unknown,
      callback: (error: unknown, stdout: string, stderr?: string) => void,
    ) => {
      setImmediate(() => {
        callback(null, '');
      });
      return { stdin: closedStdin(), kill: vi.fn() };
    },
  );
  const input = new PassThrough();
  const pending = runBuilderCommand(
    config,
    pod,
    builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
    input,
    30000,
    new AbortController().signal,
  );
  input.write('the sealed runtime base');
  const error = await pending.catch((reason: unknown) => reason);
  expect(error instanceof Error ? error.message : '').toBe(
    'Could not stream the sealed runtime base to its builder: EPIPE write EPIPE.',
  );
  expect(error instanceof Error ? errorCode(error.cause) : undefined).toBe('EPIPE');
});

test('a base stream cut short fails with its own code and both byte counts', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  host.execFile.mockImplementation(
    (
      _file: unknown,
      _args: string[],
      _options: unknown,
      callback: (error: unknown, stdout: string, stderr?: string) => void,
    ) => {
      callback(
        Object.assign(new Error('Command failed'), { code: 124 }),
        '',
        'expected 52428800 bytes, received 32768',
      );
      return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
    },
  );
  const error = await runBuilderCommand(
    config,
    pod,
    builderBaseCommand(52428800),
    'ignored',
    30000,
    new AbortController().signal,
    { exit: 124, code: 'PREPARATION_BASE_TRUNCATED', subject: 'sealed runtime base' },
  ).catch((reason: unknown) => reason);
  expect(error).toMatchObject({ name: 'ChildPodError', code: 'PREPARATION_BASE_TRUNCATED' });
  expect(error instanceof Error ? error.message : '').toBe(
    'The preparation builder received a truncated sealed runtime base: expected 52428800 bytes, received 32768.',
  );
});

const builderUnit = 'malm-preparation-' + 'a'.repeat(32);
const coordinatorUid = '10000000-0000-4000-8000-000000000001';
const builderUid = '10000000-0000-4000-8000-000000000002';
const sha256Hex = (content: string) => createHash('sha256').update(content).digest('hex');
type Preparation = z.infer<typeof portablePreparationResultSchema>;

const preparationFixture = (directory: string): Preparation =>
  portablePreparationResultSchema.parse({
    candidate: {
      kind: 'mcp-http',
      name: 'inventory',
      url: 'https://example.invalid/mcp',
      identity: { name: 'inventory' },
      inspection: { kind: 'mcp', tools: [] },
      runtime: {
        kind: 'docker',
        image: 'saved-image',
        image_id: `sha256:${'a'.repeat(64)}`,
        platform: 'linux/arm64',
        agent_installations: ['codex', 'claude'],
        working_directory: '/workspace',
      },
    },
    image_export: {
      protocol: 'preparation_image_export_v1',
      owner: {
        org_id: '20000000-0000-4000-8000-000000000001',
        evaluation_id: '20000000-0000-4000-8000-000000000002',
        execution_id: '20000000-0000-4000-8000-000000000003',
        request_id: '20000000-0000-4000-8000-000000000004',
        owner_epoch: 1,
        config_sha256: 'c'.repeat(64),
        input_sha256: 'd'.repeat(64),
      },
      candidate_sha256: 'e'.repeat(64),
      archive: join(directory, 'exports', 'image.tar'),
      archive_sha256: 'f'.repeat(64),
      archive_bytes: 1024,
      digest: `sha256:${'a'.repeat(64)}`,
      image_id: `sha256:${'b'.repeat(64)}`,
      platform: 'linux/arm64',
    },
    stopped: {
      kind: 'pod',
      schema_version: 1,
      preparation_sha256: 'a'.repeat(64),
      exit_code: 0,
    },
  });

const builderFixture = (uid = builderUid) =>
  preparationBuilderSchema.parse({
    protocol: 'controller_preparation_builder_v1',
    unit: builderUnit,
    preparation_id: 'a'.repeat(32),
    namespace: 'malm-preparation',
    name: 'builder-' + 'a'.repeat(32),
    uid,
    pod_ip: '10.0.0.1',
    observed_at: new Date().toISOString(),
  });

const receiptFixture = (
  preparation: Preparation,
  evidence: { sha256: string; bytes: number },
  coordinator = coordinatorUid,
  builder = builderUid,
) =>
  archiveReceiptSchema.parse({
    coordinator_uid: coordinator,
    builder_uid: builder,
    preparation,
    inventory: {
      archive: { sha256: 'f'.repeat(64), bytes: 1024, path: 'candidate-build-a1/candidate.tar' },
      evidence: [
        {
          sha256: evidence.sha256,
          bytes: evidence.bytes,
          path: 'candidate-build-a1/probes/verified',
        },
      ],
    },
  });

const probePath = (directory: string) => join(directory, 'exports', 'probes', 'verified');
const registryReply = (configDigest: string) => ({
  code: 0,
  stdout: JSON.stringify({ config_digest: configDigest }),
  stderr: '',
});

/** Write the export fact and builder journal so the real controller readers load them. */
const sealFacts = async (
  directory: string,
  receipt: ReturnType<typeof receiptFixture>,
  builder: ReturnType<typeof builderFixture>,
) => {
  const journal = join(directory, 'builder-journal');
  await mkdir(journal, { recursive: true });
  await writeFile(join(directory, 'builder-export.json'), JSON.stringify(receipt) + '\n', {
    mode: 0o600,
  });
  await writeFile(join(journal, 'builder.json'), JSON.stringify(builder) + '\n', { mode: 0o600 });
  vi.mocked(preparationBuilderJournal).mockReturnValue(journal);
};

const validate = (directory: string, preparation: Preparation, coordinator = coordinatorUid) =>
  validateBuilderArchive(
    config,
    builderUnit,
    directory,
    coordinator,
    preparation,
    new AbortController().signal,
  );

beforeEach(() => {
  probeOwnership.uid = 0;
  vi.mocked(runControllerRegistry).mockReset();
  vi.mocked(preparationBuilderJournal).mockReset();
});

test('validateBuilderArchive refuses a receipt from a different coordinator UID', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(
        preparation,
        { sha256: sha256Hex('ok'), bytes: 2 },
        '10000000-0000-4000-8000-000000000009',
      ),
      builderFixture(),
    );
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation archive receipt differs from the controller-captured builder output.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses a missing builder journal or a differing builder UID', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    const evidence = { sha256: sha256Hex('ok'), bytes: 2 };

    // No builder.json: the export has no owning builder to verify against.
    const journal = join(directory, 'builder-journal');
    await mkdir(journal, { recursive: true });
    await writeFile(
      join(directory, 'builder-export.json'),
      JSON.stringify(receiptFixture(preparation, evidence)) + '\n',
      { mode: 0o600 },
    );
    vi.mocked(preparationBuilderJournal).mockReturnValue(journal);
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation archive receipt differs from the controller-captured builder output.',
    );

    // A builder exists but is not the one the receipt names.
    await sealFacts(
      directory,
      receiptFixture(preparation, evidence),
      builderFixture('10000000-0000-4000-8000-000000000010'),
    );
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation archive receipt differs from the controller-captured builder output.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses a receipt whose preparation differs from the captured result', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    const tampered = portablePreparationResultSchema.parse({
      ...preparation,
      image_export: { ...preparation.image_export, image_id: `sha256:${'c'.repeat(64)}` },
    });
    await expect(validate(directory, tampered)).rejects.toThrow(
      'Preparation archive receipt differs from the controller-captured builder output.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses a registry config digest that differs from the owned image', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    vi.mocked(runControllerRegistry).mockResolvedValue(registryReply(`sha256:${'c'.repeat(64)}`));
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation image config differs from the owned builder output.',
    );
    expect(vi.mocked(runControllerRegistry).mock.calls[0]?.[1]).toMatchObject({
      operation: 'validate_candidate',
      image_export: preparation.image_export,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Probe evidence must be root-owned, single-link, 0400 and carry the recorded
// sha256, so each refusal below runs the real loop. A symlink (ELOOP) and a
// non-root-owned file need no stub; hard-link, content and size mismatches stub
// the reported uid to 0 so the ownership gate does not mask them. A fully
// sealed probe cannot be produced as non-root, so no green path is asserted.

test('validateBuilderArchive refuses a probe evidence file that is a symlink', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    vi.mocked(runControllerRegistry).mockResolvedValue(
      registryReply(preparation.image_export.image_id),
    );
    await mkdir(join(directory, 'exports', 'probes'), { recursive: true });
    await writeFile(join(directory, 'exports', 'verified-target'), 'ok');
    await symlink(join(directory, 'exports', 'verified-target'), probePath(directory));
    const error = await validate(directory, preparation).catch((reason: unknown) => reason);
    expect(errorCode(error)).toBe('ELOOP');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses probe evidence that is not root-owned', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    probeOwnership.uid = 1000;
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    vi.mocked(runControllerRegistry).mockResolvedValue(
      registryReply(preparation.image_export.image_id),
    );
    await mkdir(join(directory, 'exports', 'probes'), { recursive: true });
    await writeFile(probePath(directory), 'ok', { mode: 0o400 });
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation probe evidence no longer matches its sealed receipt.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses probe evidence that is hard-linked', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    vi.mocked(runControllerRegistry).mockResolvedValue(
      registryReply(preparation.image_export.image_id),
    );
    await mkdir(join(directory, 'exports', 'probes'), { recursive: true });
    await writeFile(probePath(directory), 'ok', { mode: 0o400 });
    await link(probePath(directory), join(directory, 'exports', 'verified-hardlink'));
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation probe evidence no longer matches its sealed receipt.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses probe evidence whose content differs from its receipt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    vi.mocked(runControllerRegistry).mockResolvedValue(
      registryReply(preparation.image_export.image_id),
    );
    await mkdir(join(directory, 'exports', 'probes'), { recursive: true });
    await writeFile(probePath(directory), 'no', { mode: 0o400 });
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation probe evidence differs from its sealed receipt.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses probe evidence whose size differs from its receipt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    vi.mocked(runControllerRegistry).mockResolvedValue(
      registryReply(preparation.image_export.image_id),
    );
    await mkdir(join(directory, 'exports', 'probes'), { recursive: true });
    await writeFile(probePath(directory), 'okok', { mode: 0o400 });
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation probe evidence no longer matches its sealed receipt.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the local source receiver forks its reader and proves the exact byte count', async () => {
  const { shellArgs } = await captureBuilderShell(builderLocalSourceCommand(4096));

  expect(shellArgs).toStrictEqual([
    'sh',
    'uid-123',
    '/bin/sh',
    '-c',
    [
      'set -eu',
      'umask 077',
      'set -C',
      'cat > /builder/local-source',
      'actual="$(wc -c < /builder/local-source)"',
      'test "$actual" = "$1" || { echo "expected $1 bytes, received $actual" >&2; exit 124; }',
    ].join('\n'),
    'local-source',
    '4096',
  ]);
});

const localSourceBytes = Buffer.from('the built linux executable');
const localSourceSha = createHash('sha256').update(localSourceBytes).digest('hex');

const stagedLocalInputs = async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-local-source-'));
  const inputs = join(root, 'inputs');
  await mkdir(inputs);
  return { root, inputs };
};

const localManifest = (path: string, overrides: { bytes?: number; sha256?: string } = {}) => ({
  files: [
    {
      path,
      bytes: overrides.bytes ?? localSourceBytes.length,
      sha256: overrides.sha256 ?? localSourceSha,
    },
  ],
});

test('a staged local source is read once and bound to the input manifest', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(inputs, 'tool'), localSourceBytes, { mode: 0o400 });
    const source = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('tool'),
    });
    expect(source).toStrictEqual({
      sha256: localSourceSha,
      bytes: localSourceBytes.length,
      body: localSourceBytes,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged local source that is a symlink is refused', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(root, 'real'), localSourceBytes);
    await symlink(join(root, 'real'), join(inputs, 'tool'));
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('tool'),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged local source that resolves outside the inputs directory is refused', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'tool'), localSourceBytes);
    await symlink(outside, join(inputs, 'link'));
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'link/tool',
      manifest: localManifest('link/tool'),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged local source whose bytes differ from its manifest checksum is refused', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(inputs, 'tool'), localSourceBytes, { mode: 0o400 });
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('tool', { sha256: '0'.repeat(64) }),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged local source above the cap is refused as too large', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(inputs, 'tool'), localSourceBytes, { mode: 0o400 });
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('tool', { bytes: preparationLocalSourceBytesLimit + 1 }),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_TOO_LARGE',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged local source path missing from the manifest is refused', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(inputs, 'tool'), localSourceBytes, { mode: 0o400 });
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('other'),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an empty staged local source is refused', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(inputs, 'tool'), Buffer.alloc(0), { mode: 0o400 });
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('tool', { bytes: 0 }),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged local source whose size differs from the manifest is refused', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(inputs, 'tool'), localSourceBytes, { mode: 0o400 });
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('tool', { bytes: localSourceBytes.length + 1 }),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const manifestFixture = () =>
  inputManifestSchema.parse({
    schema_version: 1,
    org_id: '20000000-0000-4000-8000-000000000001',
    evaluation_id: '20000000-0000-4000-8000-000000000002',
    revision: 1,
    upload_id: '20000000-0000-4000-8000-000000000005',
    files: [
      {
        path: 'tool',
        bytes: localSourceBytes.length,
        sha256: localSourceSha,
        key: 'orgs/example/inputs/files/0-tool',
      },
    ],
  });

test('the sealed local manifest is bound to the reference, its bytes and the scope', () => {
  const manifest = manifestFixture();
  const json = JSON.stringify(manifest);
  const reference = {
    key: 'orgs/example/inputs/manifest.json',
    sha256: sha256Hex(json),
    bytes: Buffer.byteLength(json),
    revision: 1,
  };
  const scope = { org_id: manifest.org_id, evaluation_id: manifest.evaluation_id };
  const bind = (
    overrides: Partial<{
      manifest: typeof manifest;
      manifestSource: Record<string, unknown> | null;
      reference: typeof reference;
      scope: typeof scope;
    }> = {},
  ) => {
    bindSealedInputManifest({
      manifest,
      manifestSource: { reference, json },
      reference,
      path: 'tool',
      scope,
      ...overrides,
    });
  };

  expect(() => {
    bind();
  }).not.toThrow();

  const refused = (overrides: Parameters<typeof bind>[0]) => {
    try {
      bind(overrides);
      return undefined;
    } catch (error) {
      return error;
    }
  };
  expect(refused({ manifest: { ...manifest, revision: 2 } })).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
  });
  expect(refused({ reference: { ...reference, sha256: '0'.repeat(64) } })).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
  });
  expect(refused({ manifestSource: { reference, json: json + ' ' } })).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
  });
  expect(
    refused({ scope: { ...scope, org_id: '20000000-0000-4000-8000-000000000009' } }),
  ).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
  });
});

const remoteTarget = {
  kind: 'mcp-http' as const,
  server_name: 'learn',
  url: 'https://learn.microsoft.com/api/mcp',
};
const remoteBase = { image_id: `sha256:${'b'.repeat(64)}`, installations: ['claude@1.0.0'] };
const remoteOutput = (candidate: Record<string, unknown> = {}) => {
  const configDigest = `sha256:${'a'.repeat(64)}`;
  return {
    config_digest: configDigest,
    candidate: {
      kind: 'mcp-http' as const,
      name: 'learn',
      url: remoteTarget.url,
      identity: { name: 'learn' },
      inspection: { kind: 'mcp' as const, tools: [], discovery: 'deferred' as const },
      runtime: {
        kind: 'docker' as const,
        image: 'malm-candidate',
        image_id: configDigest,
        platform: 'linux/amd64' as const,
        agent_installations: remoteBase.installations,
        working_directory: '/workspace',
      },
      ...candidate,
    },
  };
};
const remoteExpected = {
  target: remoteTarget,
  source: undefined,
  base: remoteBase,
  platform: 'linux/amd64',
};

test('a remote MCP candidate matches only the server and runtime that were requested', () => {
  const output = (candidate?: Record<string, unknown>) => {
    const { config_digest, candidate: built } = remoteOutput(candidate);
    return { config_digest, candidate: preparedEvalCandidateSchema.parse(built) };
  };
  expect(candidateMatchesRequest(output(), remoteExpected)).toBe(true);
  expect(candidateMatchesRequest(output({ url: 'https://evil.example/mcp' }), remoteExpected)).toBe(
    false,
  );
  expect(candidateMatchesRequest(output({ name: 'other' }), remoteExpected)).toBe(false);
  expect(
    candidateMatchesRequest(
      output({ auth: { key_env: 'TOKEN', header: 'Authorization' } }),
      remoteExpected,
    ),
  ).toBe(false);
  expect(candidateMatchesRequest(output(), { ...remoteExpected, platform: 'linux/arm64' })).toBe(
    false,
  );
  expect(
    candidateMatchesRequest(output(), {
      ...remoteExpected,
      base: { ...remoteBase, installations: ['codex@1.0.0'] },
    }),
  ).toBe(false);
});

const stdioTarget = {
  kind: 'mcp-stdio' as const,
  server_name: 'docs',
  command: 'docs-mcp',
  args: ['--stdio'],
};
const stdioSource = { kind: 'npm' as const, package: 'docs-mcp', version: '1.0.0' };
const stdioExpected = { ...remoteExpected, target: stdioTarget, source: stdioSource };

test('a stdio MCP candidate matches only the package, command, arguments and unwrapped runtime that were requested', () => {
  const output = (candidate?: Record<string, unknown>) => {
    const { config_digest, candidate: runtimeBase } = remoteOutput();
    return {
      config_digest,
      candidate: preparedEvalCandidateSchema.parse({
        kind: 'mcp-stdio',
        name: 'docs',
        command: 'docs-mcp',
        args: ['--stdio'],
        source: stdioSource,
        identity: { name: 'docs-mcp', version: '1.0.0' },
        inspection: runtimeBase.inspection,
        runtime: runtimeBase.runtime,
        ...candidate,
      }),
    };
  };
  expect(candidateMatchesRequest(output(), stdioExpected)).toBe(true);
  expect(candidateMatchesRequest(output({ command: 'other' }), stdioExpected)).toBe(false);
  expect(candidateMatchesRequest(output({ args: [] }), stdioExpected)).toBe(false);
  expect(candidateMatchesRequest(output({ name: 'other' }), stdioExpected)).toBe(false);
  expect(
    candidateMatchesRequest(
      output({ identity: { name: 'docs-mcp', version: '2.0.0' } }),
      stdioExpected,
    ),
  ).toBe(false);
  expect(
    candidateMatchesRequest(
      output({ source: { ...stdioSource, version: '2.0.0' } }),
      stdioExpected,
    ),
  ).toBe(false);
  // A recorder wrapper would buffer the server's stdio, so it is never accepted.
  const wrapped = output();
  expect(
    candidateMatchesRequest(
      {
        ...wrapped,
        candidate: {
          ...wrapped.candidate,
          runtime: {
            ...wrapped.candidate.runtime,
            cli_recorder: {
              protocol: 'cli_recorder_v1' as const,
              commands: ['docs-mcp'],
              script_sha256: 'c'.repeat(64),
              base_image_id: remoteBase.image_id,
            },
          },
        },
      },
      stdioExpected,
    ),
  ).toBe(false);
});

const pluginTarget = { kind: 'plugin' as const, format: 'claude' as const };
const pluginSource = { kind: 'npm' as const, package: 'demo-plugin', version: '1.2.3' };
const pluginOutput = (
  candidate: Record<string, unknown> = {},
  runtime: Record<string, unknown> = {},
) => {
  const { config_digest, candidate: built } = remoteOutput();
  return {
    config_digest,
    candidate: preparedEvalCandidateSchema.parse({
      kind: 'plugin',
      source: pluginSource,
      identity: { name: 'demo-plugin', version: '1.2.3', sha256: 'c'.repeat(64) },
      format: 'claude',
      root: '/opt/malm/plugin',
      inspection: { kind: 'plugin', skills: [], mcp_servers: [], extensions: [] },
      runtime: { ...built.runtime, ...runtime },
      ...candidate,
    }),
  };
};
const pluginExpected = {
  target: pluginTarget,
  source: pluginSource,
  base: remoteBase,
  platform: 'linux/amd64',
};

test.each([
  ['codex', undefined],
  ['agent-plugins', undefined],
  ['opencode', './index.js'],
] as const)('a %s plugin candidate matches its requested format', (format, entry) => {
  const expected = {
    ...pluginExpected,
    target: { ...pluginTarget, format, ...(entry ? { entry } : {}) },
  };
  const output = pluginOutput({ format, ...(entry ? { entry } : {}) });
  expect(candidateMatchesRequest(output, expected)).toBe(true);
  expect(candidateMatchesRequest(pluginOutput({ format: 'claude' }), expected)).toBe(false);
});

test('a plugin with no requested format matches the format the builder detected', () => {
  const expected = { ...pluginExpected, target: { kind: 'plugin' as const } };
  expect(candidateMatchesRequest(pluginOutput({ format: 'codex' }), expected)).toBe(true);
});

test('a plugin loads only from npm, into agents that support its format', () => {
  const npm = { kind: 'npm' };
  const agents = (...kinds: ('claude' | 'codex' | 'opencode')[]) => kinds.map((kind) => ({ kind }));
  expect(() => {
    requirePluginRequest(npm, agents('codex'), 'codex');
    requirePluginRequest(npm, agents('codex'), 'agent-plugins');
    requirePluginRequest(npm, agents('opencode'), 'opencode');
    requirePluginRequest(npm, agents('claude'), undefined);
  }).not.toThrow();
  expect(() => {
    requirePluginRequest(npm, agents('claude', 'codex'), 'claude');
  }).toThrow('codex cannot natively load claude plugins');
  expect(() => {
    requirePluginRequest(npm, agents('opencode'), 'codex');
  }).toThrow('opencode cannot natively load codex plugins');
  expect(() => {
    requirePluginRequest({ kind: 'git-repository' }, agents('codex'), 'codex');
  }).toThrow('loads a plugin only from a pinned npm package');
});

test('a plugin candidate matches only the package, root and recorder that were requested', () => {
  expect(candidateMatchesRequest(pluginOutput(), pluginExpected)).toBe(true);
  expect(
    candidateMatchesRequest(
      pluginOutput({ source: { ...pluginSource, version: '9.9.9' } }),
      pluginExpected,
    ),
  ).toBe(false);
  expect(candidateMatchesRequest(pluginOutput({ root: '/tmp/plugin' }), pluginExpected)).toBe(
    false,
  );
  expect(candidateMatchesRequest(pluginOutput({ format: 'codex' }), pluginExpected)).toBe(false);
  expect(
    candidateMatchesRequest(
      pluginOutput({ identity: { name: 'demo-plugin', version: '9.9.9', sha256: 'c'.repeat(64) } }),
      pluginExpected,
    ),
  ).toBe(false);
  expect(
    candidateMatchesRequest(pluginOutput({ identity: { name: 'demo-plugin' } }), pluginExpected),
  ).toBe(false);

  const recorded = {
    cli_recorder: {
      protocol: 'cli_recorder_v1' as const,
      commands: ['demo'],
      script_sha256: 'd'.repeat(64),
      base_image_id: remoteBase.image_id,
    },
  };
  const withCommands = { ...pluginExpected, target: { ...pluginTarget, commands: ['demo'] } };
  expect(candidateMatchesRequest(pluginOutput({}, recorded), withCommands)).toBe(true);
  expect(candidateMatchesRequest(pluginOutput(), withCommands)).toBe(false);
  expect(candidateMatchesRequest(pluginOutput({}, recorded), pluginExpected)).toBe(false);
});

test('a downloaded CLI candidate matches only the checksum the source declared', () => {
  const sha256 = 'c'.repeat(64);
  const source = { kind: 'download' as const, url: 'https://example.test/tool', sha256 };
  const target = { kind: 'cli' as const, command: 'tool' };
  const { config_digest, candidate: remote } = remoteOutput({
    kind: 'cli',
    command: 'tool',
    args: [],
    identity: { name: 'tool', sha256 },
    source,
    inspection: { kind: 'cli', command: 'tool' },
    runtime: {
      ...remoteOutput().candidate.runtime,
      cli_recorder: {
        protocol: 'cli_recorder_v1',
        commands: ['tool'],
        script_sha256: 'd'.repeat(64),
        base_image_id: remoteBase.image_id,
      },
    },
  });
  const candidate = Object.fromEntries(
    Object.entries(remote).filter(([key]) => key !== 'name' && key !== 'url'),
  );
  const expected = { target, source, base: remoteBase, platform: 'linux/amd64' };
  const output = (identity: Record<string, unknown>) => ({
    config_digest,
    candidate: preparedEvalCandidateSchema.parse({ ...candidate, identity }),
  });
  expect(candidateMatchesRequest(output({ name: 'tool', sha256 }), expected)).toBe(true);
  expect(candidateMatchesRequest(output({ name: 'tool', sha256: 'e'.repeat(64) }), expected)).toBe(
    false,
  );
});
