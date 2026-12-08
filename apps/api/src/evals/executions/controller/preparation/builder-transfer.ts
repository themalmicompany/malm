import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { objectChunkSchema } from '@malm/contracts';
import { errorCode } from '@malm/os-compat';
import type { z } from 'zod';
import { controllerChildEnvironment, controllerKubectlArgs } from '../control.ts';
import { ChildPodError } from '../runtime/child-access.ts';
import type { ChildTransport } from '../runtime/compute-inputs.ts';
import { exportTimeout } from '../runtime/child-staging.ts';
import { builderPodStateSchema, builderTransferInventorySchema } from './preparation.schema.ts';

/** The FOUND-401 wording, shared with the builder command path. */
export const builderKilledMessage =
  'The preparation builder was killed (exit 137), most likely for running out of memory while installing the package. Retry setup; if it repeats, the package needs more memory than the builder is given, so ask the Malm operator to raise the preparation memory.';

export const builderDiskMessage =
  'The preparation builder was evicted for using more than its disk allowance while building the image. Retry setup; if it repeats, the package needs more disk than the builder is given, so ask the Malm operator to raise the preparation disk.';

/** Kubelet's eviction for the pod's ephemeral-storage limit; it also kills the builder with exit 137. */
export const builderDiskEvicted = (state: z.infer<typeof builderPodStateSchema>) =>
  state.status.reason === 'Evicted' && /ephemeral/iu.test(state.status.message ?? '');

const maxTransferRetries = 2;
const stderrTailBytes = 2048;

/** A stream that ended before its declared byte count, with what the exec process reported. */
class TransferEnded extends Error {
  constructor(
    readonly exit: { code: number | null; signal: NodeJS.Signals | null },
    readonly timedOut: boolean,
    readonly stderr: string,
  ) {
    super('Preparation transfer ended before its declared byte count.');
  }
}

const verificationMarker = Buffer.from('verified\n');
const verificationMarkerHash = createHash('sha256').update(verificationMarker).digest('hex');

type BuilderTransfer = {
  namespace: string;
  name: string;
  uid: string;
  directory: string;
};

const exportScript = [
  'set -eu',
  'test "$MALM_RUNTIME_POD_UID" = "$1"',
  'base="$2"',
  'shift 2',
  'for relative do',
  '  target="$base/$relative"',
  '  [ ! -L "$target" ] && [ -f "$target" ]',
  '  [ "$(realpath -- "$target")" = "$target" ]',
  '  cat -- "$target"',
  'done',
].join('\n');

const verifyInventory = (value: z.infer<typeof builderTransferInventorySchema>, limit: number) => {
  const { archive, evidence } = builderTransferInventorySchema.parse(value);
  const paths = new Set(evidence.map((file) => file.path));
  const marker = evidence.find(
    (file) => file.path === join(dirname(archive.path), 'probes', 'verified'),
  );
  if (
    paths.size !== evidence.length ||
    evidence.some((file) => !file.path.startsWith(dirname(archive.path) + '/probes/')) ||
    marker?.bytes !== verificationMarker.length ||
    marker.sha256 !== verificationMarkerHash
  ) {
    throw new Error('Preparation evidence does not belong to the exported image.');
  }
  const files = [
    { ...archive, target: 'image.tar' },
    ...evidence.map((file) => ({
      ...file,
      target: file.path.slice(dirname(archive.path).length + 1),
    })),
  ];
  const bytes = files.reduce((total, file) => total + file.bytes, 0);
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(bytes) || bytes > limit) {
    throw new Error('Preparation transfer exceeds the admitted disk allowance.');
  }
  return { files, bytes };
};

const writeAll = async (file: FileHandle, data: Uint8Array) => {
  for (let offset = 0; offset < data.length;) {
    const { bytesWritten } = await file.write(data, offset, data.length - offset);
    if (bytesWritten <= 0) {
      throw new Error('Preparation transfer output could not be written.');
    }
    offset += bytesWritten;
  }
};

const syncDirectory = async (path: string) => {
  const directory = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
};

const receiveOnce = async (
  config: ChildTransport,
  pod: BuilderTransfer,
  files: ReturnType<typeof verifyInventory>['files'],
  bytes: number,
  destination: string,
  signal: AbortSignal,
) => {
  const existing = await lstat(destination).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  });
  if (existing) {
    throw new Error('The preparation builder output has already been received.');
  }
  const parent = dirname(destination);
  const pending = await mkdtemp(join(parent, '.preparation-output-'));
  const child = spawn(
    config.CONTROLLER_KUBECTL,
    [
      ...controllerKubectlArgs(config),
      '-n',
      pod.namespace,
      'exec',
      'pod/' + pod.name,
      '-c',
      'buildkitd',
      '--',
      '/bin/sh',
      '-c',
      exportScript,
      'export',
      pod.uid,
      pod.directory,
      ...files.map((file) => file.path),
    ],
    {
      env: controllerChildEnvironment(config),
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      killSignal: 'SIGKILL',
    },
  );
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-stderrTailBytes);
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, exitSignal) => {
        resolve({ code, signal: exitSignal });
      });
    },
  );
  void closed.catch(() => {});
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, exportTimeout(bytes));
  try {
    const stream = child.stdout[Symbol.asyncIterator]();
    let remainingChunk: Uint8Array = new Uint8Array(0);
    for (const file of files) {
      const path = join(pending, file.target);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const handle = await open(path, 'wx', 0o600);
      try {
        let remaining = file.bytes;
        const hash = createHash('sha256');
        while (remaining > 0) {
          signal.throwIfAborted();
          if (!remainingChunk.length) {
            const chunk = await stream.next();
            if (chunk.done) {
              throw new TransferEnded(await closed, timedOut, stderr);
            }
            remainingChunk = objectChunkSchema.parse(chunk.value);
          }
          const part = remainingChunk.subarray(0, remaining);
          hash.update(part);
          await writeAll(handle, part);
          remaining -= part.length;
          remainingChunk = remainingChunk.subarray(part.length);
        }
        if (hash.digest('hex') !== file.sha256) {
          throw new Error('Preparation transfer differs from its declared SHA-256.');
        }
        await handle.chmod(0o400);
        await handle.sync();
      } finally {
        await handle.close();
      }
      for (let directory = dirname(path); directory !== pending; directory = dirname(directory)) {
        await syncDirectory(directory);
      }
    }
    if (remainingChunk.length || !(await stream.next()).done) {
      throw new Error('Preparation transfer did not finish at its declared byte count.');
    }
    const ended = await closed;
    if (ended.code !== 0) {
      throw new TransferEnded(ended, timedOut, stderr);
    }
    signal.throwIfAborted();
    await syncDirectory(pending);
    await rename(pending, destination);
    await syncDirectory(parent);
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
    await rm(pending, { recursive: true, force: true });
  }
};

/** Read the builder pod once: it is only worth another stream while the same pod is running. */
export const readBuilderPod = async (
  config: ChildTransport,
  pod: Pick<BuilderTransfer, 'namespace' | 'name'>,
  signal: AbortSignal,
) => {
  try {
    const { stdout } = await promisify(execFile)(
      config.CONTROLLER_KUBECTL,
      [...controllerKubectlArgs(config), '-n', pod.namespace, 'get', 'pod', pod.name, '-o', 'json'],
      { env: controllerChildEnvironment(config), timeout: 30000, maxBuffer: 1024 ** 2, signal },
    );
    return builderPodStateSchema.parse(JSON.parse(stdout));
  } catch (error) {
    const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
    return stderr.includes('NotFound') ? ('gone' as const) : ('unknown' as const);
  }
};

const exitText = ({ code, signal }: TransferEnded['exit']) =>
  code === null ? `signal ${signal ?? 'unknown'}` : `exit ${String(code)}`;

const kubectlCause = (ended: TransferEnded) =>
  new Error(
    `kubectl ${exitText(ended.exit)}` + (ended.stderr.trim() ? `: ${ended.stderr.trim()}` : ''),
  );

/** Name why the transfer ended early, or return undefined when the same builder is still running. */
const transferCause = async (
  config: ChildTransport,
  pod: BuilderTransfer,
  ended: TransferEnded,
  signal: AbortSignal,
) => {
  const cause = kubectlCause(ended);
  if (ended.timedOut) {
    return new ChildPodError(
      'PREPARATION_TRANSFER_TIMEOUT',
      'Copying the prepared image out of the builder took longer than its transfer limit; the image may be too large or the cluster too slow.',
      undefined,
      undefined,
      { cause },
    );
  }
  const state = await readBuilderPod(config, pod, signal);
  if (state === 'unknown') {
    return new ChildPodError(
      'PREPARATION_TRANSFER_FAILED',
      `Copying the prepared image out of the builder failed (kubectl ${exitText(ended.exit)}) and the builder pod could not be read.`,
      undefined,
      undefined,
      { cause },
    );
  }
  if (state === 'gone' || state.metadata.uid !== pod.uid || state.metadata.deletionTimestamp) {
    return new ChildPodError(
      'PREPARATION_BUILDER_LOST',
      'The preparation builder pod was deleted or replaced while its image was being copied out.',
      undefined,
      undefined,
      { cause },
    );
  }
  if (builderDiskEvicted(state)) {
    return new ChildPodError(
      'PREPARATION_DISK_EXHAUSTED',
      builderDiskMessage,
      undefined,
      undefined,
      {
        cause,
      },
    );
  }
  const terminated = state.status.containerStatuses?.find((c) => c.state?.terminated)?.state
    ?.terminated;
  if (terminated && (terminated.reason === 'OOMKilled' || terminated.exitCode === 137)) {
    return new ChildPodError(
      'PREPARATION_OUT_OF_MEMORY',
      builderKilledMessage,
      undefined,
      undefined,
      { cause },
    );
  }
  if (state.status.phase === 'Failed' || state.status.reason === 'Evicted') {
    return new ChildPodError(
      'PREPARATION_BUILDER_LOST',
      `The preparation builder pod was ${state.status.reason === 'Evicted' ? 'evicted, most likely for node disk or memory pressure' : 'stopped by the cluster'} while its image was being copied out.`,
      undefined,
      undefined,
      { cause },
    );
  }
  return state.status.phase === 'Running'
    ? undefined
    : new ChildPodError(
        'PREPARATION_TRANSFER_FAILED',
        `Copying the prepared image out of the builder failed (kubectl ${exitText(ended.exit)}).`,
        undefined,
        undefined,
        { cause },
      );
};

/**
 * Read the declared archive and evidence through one UID-checked, bounded exec stream.
 * A stream that drops while the same builder pod is still running is rerun from scratch
 * (nothing partial survives an attempt); every integrity failure is final.
 */
export const transferBuilderOutputs = async (
  config: ChildTransport,
  pod: BuilderTransfer,
  inventory: z.infer<typeof builderTransferInventorySchema>,
  destination: string,
  limit: number,
  signal: AbortSignal,
) => {
  signal.throwIfAborted();
  const { files, bytes } = verifyInventory(inventory, limit);
  for (let attempt = 0; ; attempt++) {
    try {
      await receiveOnce(config, pod, files, bytes, destination, signal);
      return;
    } catch (error) {
      if (!(error instanceof TransferEnded)) {
        throw error;
      }
      signal.throwIfAborted();
      const named = await transferCause(config, pod, error, signal);
      if (named) {
        throw named;
      }
      if (attempt >= maxTransferRetries) {
        throw new ChildPodError(
          'PREPARATION_TRANSFER_FAILED',
          `Copying the prepared image out of the builder dropped ${String(attempt + 1)} times while the builder was still running (kubectl ${exitText(error.exit)}).`,
          undefined,
          undefined,
          { cause: kubectlCause(error) },
        );
      }
    }
  }
};
