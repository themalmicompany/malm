import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import type { ChildTransport } from './compute-inputs.ts';

const host = vi.hoisted(
  (): {
    spawn: Mock<(command: string, args: string[], options: object) => unknown>;
    archive: { stderr: string; code: number | null };
    receiver: { stderr: string; code: number | null };
    receiverEarly: boolean;
  } => ({
    spawn: vi.fn(),
    archive: { stderr: '', code: 0 },
    receiver: { stderr: '', code: 0 },
    receiverEarly: false,
  }),
);

vi.mock('node:child_process', () => ({ spawn: host.spawn, execFile: vi.fn() }));

import { stageChildInputs } from './child-staging.ts';
import { stageRuntimeDirectory } from './compute-inputs.ts';

class FakeTransfer extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn();
}

const config: ChildTransport = {
  CONTROLLER_KUBECTL: '/usr/local/bin/kubectl',
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
};
const failure = 'Child input staging failed; the pod never received its invocation.';
const pod = {
  unit: 'malm-report-' + 'a'.repeat(32),
  entry: 'controller-report.js' as const,
  namespace: 'malm-rehearsal',
  name: 'child-' + 'b'.repeat(32),
  uid: 'c0ffee00-0000-4000-8000-000000000000',
  node_name: 'node-a',
  node_uid: 'c0ffee00-0000-4000-8000-000000000001',
  policy_uid: 'c0ffee00-0000-4000-8000-000000000002',
  pod_pids_limit: 192 as const,
  intent_id: 'c0ffee00-0000-4000-8000-000000000003',
  journal: '/controller/children/' + 'malm-report-' + 'a'.repeat(32),
  directory: '',
};

/** The staged source is walked for its exact regular-file bytes, so it must exist. */
let sourceDirectory: string;
const stagedBytes = 8;
const receiverScript =
  'set -eu; test "$MALM_RUNTIME_POD_UID" = "$1"; umask 077; ' +
  'mkdir -p -- "$2"; tar --no-same-owner --strip-components=1 -xf - -C "$2"; ' +
  `actual="$(find "$2" -type f -printf '%s\\n' | awk '{ total += $1 } END { print total + 0 }')"; ` +
  'test "$actual" = "$3" || { echo "expected $3 bytes, received $actual" >&2; exit 124; }';

beforeEach(async () => {
  vi.clearAllMocks();
  sourceDirectory = await mkdtemp(join(tmpdir(), 'malm-stage-'));
  await writeFile(join(sourceDirectory, 'entry'), 'entry');
  await mkdir(join(sourceDirectory, 'sub'));
  await writeFile(join(sourceDirectory, 'sub', 'evidence'), 'one');
  pod.directory = sourceDirectory;
  host.archive = { stderr: '', code: 0 };
  host.receiver = { stderr: '', code: 0 };
  host.receiverEarly = false;
  host.spawn.mockImplementation((command) => {
    const transfer = new FakeTransfer();
    const side = command === 'tar' ? host.archive : host.receiver;
    if (command === 'tar') {
      setImmediate(() => {
        transfer.stderr.write(side.stderr);
        transfer.stdout.end('entry');
        transfer.emit('close', side.code);
      });
      return transfer;
    }
    if (host.receiverEarly) {
      transfer.stdin.on('error', () => {});
      setImmediate(() => {
        transfer.stderr.write(side.stderr);
        transfer.stdin.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        transfer.emit('close', side.code);
      });
      return transfer;
    }
    transfer.stdin.resume();
    transfer.stdin.on('finish', () => {
      transfer.stderr.write(side.stderr);
      transfer.emit('close', side.code);
    });
    return transfer;
  });
});

afterEach(async () => {
  await rm(sourceDirectory, { recursive: true, force: true });
});

const stage = (signal = new AbortController().signal) =>
  stageRuntimeDirectory(
    config,
    {
      pod: { namespace: pod.namespace, name: pod.name, pod_uid: pod.uid },
      source: pod.directory,
      target: pod.directory,
      failure,
      mkdirParents: true,
    },
    signal,
  );

/** The thrown failure, proven to be an Error so its message and cause are readable. */
const staged = async () => {
  const error = await stage().catch((thrown: unknown) => thrown);
  if (!(error instanceof Error)) {
    throw new Error('Staging did not fail with an error.');
  }
  return error;
};

test('an archive permission failure keeps the errno and path in the error and its cause', async () => {
  host.archive = {
    stderr: 'tar: /controller/reports/hash/runtime: Cannot open: Permission denied\n',
    code: 2,
  };

  const error = await staged();

  expect(error.message).toBe(failure + ' EACCES (/controller/reports/hash/runtime)');
  expect(error.cause).toMatchObject({
    code: 'EACCES',
    path: '/controller/reports/hash/runtime',
  });
});

test('the receiver strips the archive root so it never restores the mount root metadata', async () => {
  await stage();

  const receiver = host.spawn.mock.calls.find(([command]) => command === config.CONTROLLER_KUBECTL);
  expect(receiver?.[1]).toStrictEqual([
    '--kubeconfig',
    config.CONTROLLER_KUBECONFIG,
    '-n',
    pod.namespace,
    'exec',
    '-i',
    'pod/' + pod.name,
    '-c',
    'runtime',
    '--',
    '/bin/sh',
    '-c',
    receiverScript,
    'stage',
    pod.uid,
    pod.directory,
    String(stagedBytes),
  ]);
});

test('a receiver failure keeps its own errno when the archive succeeded', async () => {
  host.receiver = {
    stderr: 'tar: /opt/malm/compute/inputs: Cannot write: Read-only file system\n',
    code: 2,
  };

  const error = await staged();

  expect(error.message).toBe(failure + ' EROFS (/opt/malm/compute/inputs)');
  expect(error.cause).toMatchObject({
    code: 'EROFS',
    path: '/opt/malm/compute/inputs',
  });
});

test('a receiver that extracts fewer bytes than the source fails with its own code', async () => {
  host.receiver = { stderr: 'expected 8 bytes, received 3\n', code: 124 };

  const error = await staged();

  expect(error).toMatchObject({ code: 'CHILD_STAGING_TRUNCATED' });
  expect(error.message).toBe(failure + ' expected 8 bytes, received 3');
});

test('a receiver that exits before the archive finishes still names its errno', async () => {
  host.receiverEarly = true;
  host.receiver = {
    stderr: 'tar: /opt/malm/compute/inputs: Cannot write: No space left on device\n',
    code: 2,
  };

  const error = await staged();

  expect(error.message).toBe(failure + ' ENOSPC (/opt/malm/compute/inputs)');
  expect(error.cause).toMatchObject({
    code: 'ENOSPC',
    path: '/opt/malm/compute/inputs',
  });
});

test('a receiver failure names the failing archive member', async () => {
  host.receiver = {
    stderr: 'tar: ./sub: Cannot mkdir: Permission denied\n',
    code: 2,
  };

  const error = await staged();

  expect(error.message).toBe(failure + ' EACCES (./sub: Cannot mkdir: Permission denied)');
  expect(error.cause).toMatchObject({ code: 'EACCES' });
});

test('a member name cannot put control characters into the diagnosed line', async () => {
  host.receiver = {
    stderr: 'tar: ./evil\u001b[31m: Cannot open: Permission denied\n',
    code: 2,
  };

  const error = await staged();

  expect(error.message).not.toContain('\u001b');
  expect(error.message).toContain('EACCES (./evil [31m: Cannot open: Permission denied)');
});

test('a warning before the failing line does not hide the errno', async () => {
  host.receiver = {
    stderr:
      "tar: Removing leading `/' from member names\ntar: /in: Cannot open: No such file or directory\n",
    code: 2,
  };

  const error = await staged();

  expect(error.message).toBe(failure + ' ENOENT (/in)');
});

test('an undiagnosed exit still names the failing side and its code', async () => {
  host.archive = { stderr: 'tar: short read\n', code: 2 };

  const error = await staged();

  expect(error.message).toBe(failure + ' archive exited 2');
  expect(error.cause).toMatchObject({ code: 'CHILD_TRANSFER' });
});

test('child staging carries the transfer errno and path into its own failure', async () => {
  host.archive = {
    stderr: 'tar: /controller/reports/hash/runtime: Cannot open: Permission denied\n',
    code: 2,
  };

  const error = await stageChildInputs(config, pod, new AbortController().signal).catch(
    (thrown: unknown) => thrown,
  );

  expect(error).toMatchObject({ name: 'ChildStagingError', code: 'CHILD_STAGING_FAILED' });
  expect(error).toBeInstanceOf(Error);
  if (!(error instanceof Error)) {
    throw new Error('Child staging did not fail with an error.');
  }
  expect(error.message).toContain('EACCES (/controller/reports/hash/runtime)');
  expect(error.cause).toMatchObject({
    cause: { code: 'EACCES', path: '/controller/reports/hash/runtime' },
  });
});
