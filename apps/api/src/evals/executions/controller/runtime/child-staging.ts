import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { parseJson } from '@malm/contracts';
import { analysisArtifactLimits, inputPathSchema } from '@malm/eval-contracts';
import { controllerChildEnvironment, controllerKubectlArgs } from '../control.ts';
import { ChildTransferError, stageRuntimeDirectory } from './compute-inputs.ts';
import type { ChildTransport } from './compute-inputs.ts';
import type { ChildPod } from './child-pod.ts';
import { childAnalysisOutputSchema } from './child.schema.ts';

/** The transfer surface shared by child pods and the preparation coordinator. */
export type ChildPodTransfer = Pick<ChildPod, 'namespace' | 'name' | 'uid' | 'directory'>;

/** Retain the pod and journal whenever an export cannot be proven. */
export class ChildRetainError extends Error {
  readonly retain = true;
  readonly code = 'CHILD_OUTPUT_RETAINED';

  constructor(message: string, options?: ErrorOptions) {
    super(message + ' Operator action: inspect the child journal before retrying.', options);
    this.name = 'ChildRetainError';
  }
}

/** Inputs never reached the pod, so the unverified pod is deleted rather than retained. */
export class ChildStagingError extends Error {
  readonly code = 'CHILD_STAGING_FAILED';

  constructor(message: string, options?: ErrorOptions) {
    super(
      message +
        ' Operator action: retry; the unverified pod is deleted by UID and nothing is retained.',
      options,
    );
    this.name = 'ChildStagingError';
  }
}

export const childOutputName = (path: string) => {
  const parsed = inputPathSchema.safeParse(path);
  if (!parsed.success) {
    throw new ChildRetainError('Child output path escapes its private directory.');
  }
  return parsed.data;
};

export const stageChildInputs = async (
  config: ChildTransport,
  pod: ChildPodTransfer,
  signal: AbortSignal,
) => {
  try {
    await stageRuntimeDirectory(
      config,
      { namespace: pod.namespace, name: pod.name, pod_uid: pod.uid },
      pod.directory,
      pod.directory,
      signal,
      'Child input staging failed; the pod never received its invocation.',
      true,
    );
  } catch (error) {
    if (error instanceof ChildStagingError) {
      throw error;
    }
    const detail = error instanceof ChildTransferError ? ' ' + error.detail : '';
    throw new ChildStagingError(
      'Child input staging failed; the pod never received its invocation.' + detail,
      { cause: error },
    );
  }
};

type DeclaredOutput = {
  path: string;
  maxBytes: number;
  optional?: boolean;
  sha256?: string;
  bytes?: number;
};

const exportScript = [
  'set -eu',
  'test "$MALM_RUNTIME_POD_UID" = "$1"',
  'base="$2"',
  'path="$3"',
  'case "$path" in /*|..|../*|*/..|*/../*) exit 4;; esac',
  'target="$base/$path"',
  '[ ! -L "$target" ] || exit 4',
  'if [ -f "$target" ]; then',
  '  [ "$(realpath -- "$target")" = "$target" ] || exit 4',
  '  stat -c %s -- "$target"',
  '  exec cat -- "$target"',
  'fi',
  'if [ "$4" = optional ]; then printf "missing\\n"; exit 0; fi',
  'exit 3',
].join('\n');

/** A declared cap may need longer than a small one; a fixed timeout would fail a valid export. */
export const exportTimeout = (maxBytes: number) => 30000 + Math.floor(maxBytes / 1024 ** 2) * 1000;
/** The length header is one decimal count; anything longer is not a child export. */
const headerLimit = 64;

const writeAll = async (file: FileHandle, data: Buffer) => {
  for (let offset = 0; offset < data.length;) {
    const { bytesWritten } = await file.write(data, offset, data.length - offset);
    if (bytesWritten <= 0) {
      throw new ChildRetainError('Child output could not be written; retain the original pod.');
    }
    offset += bytesWritten;
  }
};

/**
 * Stream one declared output into its pending file while counting bytes and hashing.
 * The controller never buffers the child's bytes, so a declared size cannot allocate
 * memory: `maxBytes` is the controller's own cap for this output kind and a stream
 * that exceeds it, or disagrees with its declared bytes or SHA-256, is retained.
 */
const readOutput = async (
  config: ChildTransport,
  pod: ChildPodTransfer,
  output: DeclaredOutput,
  pending: string,
) => {
  const path = childOutputName(output.path);
  const marker = output.optional ? 'optional' : 'required';
  const file = await open(pending, 'wx', 0o600);
  const hash = createHash('sha256');
  let observed = 0;
  let header = Buffer.alloc(0);
  let declared: number | 'missing' | undefined;
  const child = spawn(
    config.CONTROLLER_KUBECTL,
    [
      ...controllerKubectlArgs(config),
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
      exportScript,
      'export',
      pod.uid,
      pod.directory,
      path,
      marker,
    ],
    {
      env: controllerChildEnvironment(config),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  // Drain only: the child's own stderr is never trusted in a controller message.
  child.stderr.resume();
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  exit.catch(() => {});
  const timer = setTimeout(() => child.kill('SIGKILL'), exportTimeout(output.maxBytes));
  const abort = (message: string) => {
    child.kill('SIGKILL');
    return new ChildRetainError(message);
  };
  try {
    for await (const chunk of child.stdout) {
      let data: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (declared === undefined) {
        header = Buffer.concat([header, data]);
        const newline = header.indexOf('\n');
        if (newline < 0) {
          if (header.length > headerLimit) {
            throw abort('Child output export has no length header.');
          }
          continue;
        }
        const value = header.subarray(0, newline).toString('utf8');
        data = header.subarray(newline + 1);
        header = Buffer.alloc(0);
        if (value === 'missing' && output.optional) {
          declared = 'missing';
        } else {
          const bytes = Number(value);
          if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > output.maxBytes) {
            throw abort('Child output differs from its declared byte bound.');
          }
          declared = bytes;
        }
      }
      if (data.length > 0) {
        observed += data.length;
        if (observed > output.maxBytes || (typeof declared === 'number' && observed > declared)) {
          throw abort('Child output exceeds its declared byte bound.');
        }
        hash.update(data);
        await writeAll(file, data);
      }
    }
    const code = await exit.catch((error: unknown) => {
      throw new ChildRetainError(
        'Child output export failed; retain the original pod and journal.',
        { cause: error },
      );
    });
    if (code !== 0) {
      throw new ChildRetainError(
        'Child output export failed; retain the original pod and journal.',
      );
    }
    if (declared === undefined) {
      throw new ChildRetainError('Child output export has no length header.');
    }
    if (declared === 'missing') {
      if (observed > 0) {
        throw new ChildRetainError('Child output declared absent but streamed bytes.');
      }
      return null;
    }
    if (observed !== declared) {
      throw new ChildRetainError('Child output differs from its declared byte count.');
    }
    if (output.bytes !== undefined && observed !== output.bytes) {
      throw new ChildRetainError('Child output differs from its declared byte count.');
    }
    const sha = hash.digest('hex');
    if (output.sha256 !== undefined && sha !== output.sha256) {
      throw new ChildRetainError('Child output differs from its declared SHA-256.');
    }
    await file.sync();
    return { path, bytes: observed, sha256: sha };
  } finally {
    clearTimeout(timer);
    // A write failure must not leave kubectl streaming into a sink that is gone.
    child.kill('SIGKILL');
    await file.close();
  }
};

/** Copy only declared outputs back; every write is rooted in the pod directory. */
export const exportChildOutputs = async (
  config: ChildTransport,
  pod: ChildPodTransfer,
  outputs: DeclaredOutput[],
) => {
  const written: { path: string; bytes: number; sha256: string }[] = [];
  for (const output of outputs) {
    const target = join(pod.directory, childOutputName(output.path));
    if (!target.startsWith(pod.directory + '/')) {
      throw new ChildRetainError('Child output escapes its private directory.');
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const pending = join(
      dirname(target),
      '.' + basename(output.path) + '.' + randomUUID() + '.pending',
    );
    let observed;
    try {
      observed = await readOutput(config, pod, output, pending);
    } catch (error) {
      await unlink(pending).catch(() => {});
      throw error;
    }
    if (!observed) {
      continue;
    }
    try {
      await rename(pending, target);
    } catch (error) {
      await unlink(pending).catch(() => {});
      throw new ChildRetainError(
        'Child output could not be published; retain the original pod and journal.',
        { cause: error },
      );
    }
    written.push(observed);
  }
  return written;
};

/**
 * Export only what the analysis entry declared: its preparation record, or the
 * run's output record plus every file in its bounded artifact inventory.
 */
export const exportAnalysisOutputs = async (
  config: ChildTransport,
  pod: ChildPodTransfer,
  preparing: boolean,
) => {
  if (preparing) {
    return exportChildOutputs(config, pod, [
      { path: 'prepared.json', maxBytes: analysisArtifactLimits.metadata },
    ]);
  }
  const [record] = await exportChildOutputs(config, pod, [
    { path: 'analysis-output.json', maxBytes: analysisArtifactLimits.metadata },
  ]);
  if (!record) {
    throw new ChildRetainError('Analysis output record is missing; retain the pod.');
  }
  let parsed;
  try {
    parsed = childAnalysisOutputSchema.parse(
      parseJson(await readFile(join(pod.directory, 'analysis-output.json'), 'utf8')),
    );
  } catch (error) {
    throw new ChildRetainError('Analysis output record cannot be read; retain the pod.', {
      cause: error,
    });
  }
  const prefix = relative(pod.directory, parsed.directory);
  if (!prefix || prefix.startsWith('..') || isAbsolute(prefix)) {
    throw new ChildRetainError('Analysis output escapes its private directory; retain the pod.');
  }
  const exported = await exportChildOutputs(
    config,
    pod,
    parsed.manifest.files.map((file) => ({
      path: join(prefix, file.path),
      maxBytes: analysisArtifactLimits.bytes,
      sha256: file.sha256,
      bytes: file.bytes,
    })),
  );
  return [record, ...exported];
};
