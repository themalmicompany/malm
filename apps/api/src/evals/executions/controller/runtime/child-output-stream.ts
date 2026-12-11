/** Read one declared child output back over `kubectl exec`, bounded and hashed. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { inputPathSchema } from '@malm/eval-contracts';
import { controllerChildEnvironment, controllerKubectlArgs } from '../control.ts';
import type { ChildTransport } from './compute-inputs.ts';
import type { ChildPod } from './child-pod.ts';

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

export const childOutputName = (path: string) => {
  const parsed = inputPathSchema.safeParse(path);
  if (!parsed.success) {
    throw new ChildRetainError('Child output path escapes its private directory.');
  }
  return parsed.data;
};

export type DeclaredOutput = {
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
type OutputStream = {
  declared: number | 'missing' | undefined;
  observed: number;
  header: Buffer;
};

const spawnExport = (config: ChildTransport, pod: ChildPodTransfer, output: DeclaredOutput) =>
  spawn(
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
      childOutputName(output.path),
      output.optional ? 'optional' : 'required',
    ],
    {
      env: controllerChildEnvironment(config),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

/** The declared length header; undefined means the stream is not a child export. */
const declaredLength = (value: string, output: DeclaredOutput) => {
  if (value === 'missing' && output.optional) {
    return 'missing' as const;
  }
  const bytes = Number(value);
  return Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= output.maxBytes ? bytes : undefined;
};

/** Consume the length header; returns the body bytes, or null until the header is complete. */
const readHeader = (
  state: OutputStream,
  data: Buffer,
  { output, abort }: { output: DeclaredOutput; abort: (message: string) => Error },
) => {
  state.header = Buffer.concat([state.header, data]);
  const newline = state.header.indexOf('\n');
  if (newline < 0) {
    if (state.header.length > headerLimit) {
      throw abort('Child output export has no length header.');
    }
    return null;
  }
  const value = state.header.subarray(0, newline).toString('utf8');
  const body = state.header.subarray(newline + 1);
  state.header = Buffer.alloc(0);
  const declared = declaredLength(value, output);
  if (declared === undefined) {
    throw abort('Child output differs from its declared byte bound.');
  }
  state.declared = declared;
  return body;
};

const exceedsBound = ({ declared, observed }: OutputStream, output: DeclaredOutput) =>
  observed > output.maxBytes || (typeof declared === 'number' && observed > declared);

const streamOutput = async (
  child: ReturnType<typeof spawnExport>,
  sink: { output: DeclaredOutput; file: FileHandle; hash: ReturnType<typeof createHash> },
  abort: (message: string) => Error,
) => {
  const { output, file, hash } = sink;
  const state: OutputStream = { declared: undefined, observed: 0, header: Buffer.alloc(0) };
  for await (const chunk of child.stdout) {
    let data: Buffer | null = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (state.declared === undefined) {
      data = readHeader(state, data, { output, abort });
    }
    if (data && data.length > 0) {
      state.observed += data.length;
      if (exceedsBound(state, output)) {
        throw abort('Child output exceeds its declared byte bound.');
      }
      hash.update(data);
      await writeAll(file, data);
    }
  }
  return state;
};

const verifyAbsent = (observed: number) => {
  if (observed > 0) {
    throw new ChildRetainError('Child output declared absent but streamed bytes.');
  }
  return null;
};

/** The stream's declared and observed bytes and digest must agree with the declaration. */
const verifyOutput = (
  { declared, observed }: OutputStream,
  output: DeclaredOutput,
  hash: ReturnType<typeof createHash>,
) => {
  if (declared === undefined) {
    throw new ChildRetainError('Child output export has no length header.');
  }
  if (declared === 'missing') {
    return verifyAbsent(observed);
  }
  if (observed !== declared || (output.bytes !== undefined && observed !== output.bytes)) {
    throw new ChildRetainError('Child output differs from its declared byte count.');
  }
  const sha = hash.digest('hex');
  if (output.sha256 !== undefined && sha !== output.sha256) {
    throw new ChildRetainError('Child output differs from its declared SHA-256.');
  }
  return { path: childOutputName(output.path), bytes: observed, sha256: sha };
};

/**
 * Stream one declared output into its pending file while counting bytes and hashing.
 * The controller never buffers the child's bytes, so a declared size cannot allocate
 * memory: `maxBytes` is the controller's own cap for this output kind and a stream
 * that exceeds it, or disagrees with its declared bytes or SHA-256, is retained.
 */
export const readOutput = async (
  config: ChildTransport,
  pod: ChildPodTransfer,
  { output, pending }: { output: DeclaredOutput; pending: string },
) => {
  // Refuse an escaping path before anything is opened or spawned.
  childOutputName(output.path);
  const file = await open(pending, 'wx', 0o600);
  const hash = createHash('sha256');
  const child = spawnExport(config, pod, output);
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
    const state = await streamOutput(child, { output, file, hash }, abort);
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
    const verified = verifyOutput(state, output, hash);
    if (verified) {
      await file.sync();
    }
    return verified;
  } finally {
    clearTimeout(timer);
    // A write failure must not leave kubectl streaming into a sink that is gone.
    child.kill('SIGKILL');
    await file.close();
  }
};
