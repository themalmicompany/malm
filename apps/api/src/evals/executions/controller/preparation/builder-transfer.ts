import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { objectChunkSchema } from '@malm/contracts';
import { errorCode } from '@malm/os-compat';
import type { z } from 'zod';
import { controllerChildEnvironment, controllerKubectlArgs } from '../control.ts';
import type { ChildTransport } from '../runtime/compute-inputs.ts';
import { exportTimeout } from '../runtime/child-staging.ts';
import { builderTransferInventorySchema } from './preparation.schema.ts';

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

/** Read the declared archive and evidence through one UID-checked, bounded exec stream. */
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
  child.stderr.resume();
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  void closed.catch(() => {});
  const timer = setTimeout(() => child.kill('SIGKILL'), exportTimeout(bytes));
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
              throw new Error('Preparation transfer ended before its declared byte count.');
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
    if (remainingChunk.length || !(await stream.next()).done || (await closed) !== 0) {
      throw new Error('Preparation transfer did not finish at its declared byte count.');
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
