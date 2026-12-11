import { spawn, type ChildProcess } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { controllerComputeWorkspace } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerChildEnvironment, controllerKubectlArgs } from '../control.ts';
import type { ComputeAllocation } from './compute.schema.ts';

export type ChildTransport = Pick<
  ExecutionControllerConfig,
  'CONTROLLER_KUBECTL' | 'CONTROLLER_KUBECONFIG'
>;

export type ChildPodRef = { namespace: string; name: string; pod_uid: string };

/** The errno wording `tar` prints when it cannot read or write its own path. */
const transferErrnos: ReadonlyArray<readonly [RegExp, string]> = [
  [/permission denied/iu, 'EACCES'],
  [/operation not permitted/iu, 'EPERM'],
  [/no such file or directory/iu, 'ENOENT'],
  [/is a directory/iu, 'EISDIR'],
  [/not a directory/iu, 'ENOTDIR'],
  [/read-only file system/iu, 'EROFS'],
  [/no space left on device/iu, 'ENOSPC'],
  [/disk quota exceeded/iu, 'EDQUOT'],
];
/** One tool line is enough for a diagnosis; the archive itself is never inspected. */
const diagnosisBytes = 2048;
/** A member name may be long; its errno and first characters still identify it. */
const diagnosisLineBytes = 512;
/** The receiver's verified-size exit: the extracted bytes fell short of the source. */
const stagingTruncatedExit = 124;

/** The regular-file bytes the receiver must extract; a cut stream stops short of this. */
const regularFileBytes = async (directory: string, signal: AbortSignal): Promise<number> => {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    signal.throwIfAborted();
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      bytes += await regularFileBytes(path, signal);
    } else if (entry.isFile()) {
      bytes += (await lstat(path)).size;
    }
  }
  return bytes;
};

type TransferDiagnosis = { code: string; path?: string; detail: string };

/**
 * A transfer failure keeps only what the failing tool named: its errno and the
 * path. The archive bytes never reach the message or its cause.
 */
export class ChildTransferError extends Error {
  readonly code: string;
  readonly path: string | undefined;
  readonly detail: string;

  constructor(failure: string, diagnosis: TransferDiagnosis) {
    const cause = Object.assign(new Error(diagnosis.detail), {
      code: diagnosis.code,
      ...(diagnosis.path ? { path: diagnosis.path } : {}),
    });
    super(failure + ' ' + diagnosis.detail, { cause });
    this.name = 'ChildTransferError';
    this.code = diagnosis.code;
    this.path = diagnosis.path;
    this.detail = diagnosis.detail;
  }
}

/** The failing line is a path and an errno, never file bytes. */
const diagnosisDetail = (errno: string, line: string): TransferDiagnosis => {
  // A member name is arbitrary upload text, so drop control characters before it reaches a message.
  const message = line
    .replace(/^[a-z][a-z0-9-]*:\s*/iu, '')
    .replaceAll(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, diagnosisLineBytes);
  const separator = message.indexOf(': ');
  const path = separator > 0 ? message.slice(0, separator) : '';
  if (path.startsWith('/')) {
    return { code: errno, path, detail: `${errno} (${path})` };
  }
  // A receiver names the failing archive member relative to its target, so keep
  // the whole line: it is the only place that entry's name is reported.
  return message.length > 0
    ? { code: errno, detail: `${errno} (${message})` }
    : { code: errno, detail: errno };
};

/** Keep only what a failed `tar` names: its errno and the path, never file bytes. */
const transferDiagnosis = (label: string, code: number | null, stderr: string) => {
  const line = stderr
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0 && transferErrnos.some(([pattern]) => pattern.test(entry)));
  const errno = line ? transferErrnos.find(([pattern]) => pattern.test(line))?.[1] : undefined;
  if (!line || !errno) {
    return {
      code: 'CHILD_TRANSFER',
      detail: code === null ? `${label} did not start` : `${label} exited ${String(code)}`,
    };
  }
  return diagnosisDetail(errno, line);
};

/** One directory transfer into an exact pod path. */
export type RuntimeDirectoryTransfer = {
  pod: ChildPodRef;
  source: string;
  target: string;
  failure: string;
  mkdirParents?: boolean;
};

// The target is often the mount root of the pod's own emptyDir, which kubelet
// creates as root with the pod's group. Extracting the archive's `.` member
// would restore that root's mode and mtime, which uid 2000 does not own, and
// `tar` stops with EPERM before extracting anything. Stripping the leading
// `.` leaves the root untouched; every entry lands under it with the archive's
// modes, reduced by umask 077.
const receiverScript = (mkdirParents: boolean) =>
  'set -eu; test "$MALM_RUNTIME_POD_UID" = "$1"; umask 077; ' +
  (mkdirParents ? 'mkdir -p -- "$2"' : 'mkdir -- "$2"') +
  '; tar --no-same-owner --strip-components=1 -xf - -C "$2"; ' +
  // `tar` must not be the exec session's own process: an exec'd stdin
  // reader gets its stream cut short and still exits 0 (FOUND-324 proof).
  `actual="$(find "$2" -type f -printf '%s\\n' | awk '{ total += $1 } END { print total + 0 }')"; ` +
  `test "$actual" = "$3" || { echo "expected $3 bytes, received $actual" >&2; exit ${String(stagingTruncatedExit)}; }`;

const stderrOf = (stream: Readable | null) => {
  let text = '';
  stream?.on('data', (chunk: Buffer) => {
    if (text.length < diagnosisBytes) {
      text += chunk.toString('utf8').slice(0, diagnosisBytes - text.length);
    }
  });
  return () => text;
};

const exitOf = (process: ChildProcess) =>
  new Promise<number | null>((resolve) => {
    process.once('error', () => {
      resolve(null);
    });
    process.once('close', resolve);
  });

/**
 * The archive reads the controller's own path, so its failure is the cause
 * worth keeping; the receiver only reports that the stream stopped.
 */
const stagingDiagnosis = (
  codes: { source: number | null; target: number | null },
  stderr: { archive: () => string; receiver: () => string },
): TransferDiagnosis =>
  codes.source !== 0
    ? transferDiagnosis('archive', codes.source, stderr.archive())
    : codes.target === stagingTruncatedExit
      ? {
          code: 'CHILD_STAGING_TRUNCATED',
          detail:
            stderr
              .receiver()
              .replaceAll(/\p{Cc}+/gu, ' ')
              .trim()
              .slice(0, diagnosisBytes) || 'the staged archive was truncated',
        }
      : transferDiagnosis('receiver', codes.target, stderr.receiver());

/** Stream one controller directory into an exact pod path, guarded by its pod UID. */
export const stageRuntimeDirectory = async (
  config: ChildTransport,
  transfer: RuntimeDirectoryTransfer,
  signal: AbortSignal,
) => {
  const { pod, source, target, failure } = transfer;
  signal.throwIfAborted();
  const env = controllerChildEnvironment(config);
  const expectedBytes = await regularFileBytes(source, signal);
  const archive = spawn('tar', ['-C', source, '-cf', '-', '.'], {
    env,
    signal,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const receiver = spawn(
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
      receiverScript(transfer.mkdirParents ?? false),
      'stage',
      pod.pod_uid,
      target,
      String(expectedBytes),
    ],
    {
      env,
      signal,
      stdio: ['pipe', 'ignore', 'pipe'],
    },
  );
  const stderr = { archive: stderrOf(archive.stderr), receiver: stderrOf(receiver.stderr) };
  const sourceExit = exitOf(archive);
  const targetExit = exitOf(receiver);
  try {
    let streamed: unknown;
    try {
      await pipeline(archive.stdout, receiver.stdin, { signal });
    } catch (error) {
      // A receiver that exits early closes the pipe; its own errno is more useful.
      streamed = error;
    }
    const codes = { source: await sourceExit, target: await targetExit };
    if (codes.source !== 0 || codes.target !== 0) {
      signal.throwIfAborted();
      throw new ChildTransferError(failure, stagingDiagnosis(codes, stderr));
    }
    if (streamed instanceof Error) {
      throw streamed;
    }
    if (streamed !== undefined) {
      throw new Error(failure, { cause: streamed });
    }
  } finally {
    archive.kill('SIGTERM');
    receiver.kill('SIGTERM');
    await Promise.all([sourceExit, targetExit]);
  }
};

export const stageComputeInputs = async (
  config: ExecutionControllerConfig,
  { allocation, directory }: { allocation: ComputeAllocation; directory: string },
  signal: AbortSignal,
) =>
  stageRuntimeDirectory(
    config,
    {
      pod: {
        namespace: allocation.namespace,
        name: allocation.name,
        pod_uid: allocation.placement.pod_uid,
      },
      source: directory,
      target: controllerComputeWorkspace + '/inputs',
      failure: 'Compute input transfer failed; retain the original pod and workspace.',
    },
    signal,
  );
