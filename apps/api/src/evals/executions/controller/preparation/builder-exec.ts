import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { parseJson } from '@malm/contracts';
import { errorCode, exitCode } from '@malm/os-compat';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerChildEnvironment, controllerKubectlArgs } from '../control.ts';
import { ChildPodError } from '../runtime/child-pod.ts';
import {
  builderKilledExit,
  builderManifestPath,
  builderRuntimeMissingExit,
} from './builder-commands.ts';
import {
  builderDiskEvicted,
  builderDiskMessage,
  builderKilledMessage,
  readBuilderPod,
} from './builder-transfer.ts';
import { builderRefusalSchema } from './preparation.schema.ts';

const builderEvictionPollMs = 1000;

type BuilderPod = { namespace: string; name: string; uid: string };

/** Name a builder exit 137: a disk eviction when kubelet recorded one, else the memory kill. */
const builderKilledCause = async (
  config: ExecutionControllerConfig,
  pod: { namespace: string; name: string },
  signal: AbortSignal,
) => {
  // Kubelet kills the containers before it records the eviction, so look a few times.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const state = await readBuilderPod(config, pod, signal);
    if (typeof state !== 'string' && builderDiskEvicted(state)) {
      return new ChildPodError('PREPARATION_DISK_EXHAUSTED', builderDiskMessage);
    }
    if (typeof state === 'string' || state.status.phase !== 'Running' || signal.aborted) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, builderEvictionPollMs));
  }
  return new ChildPodError('PREPARATION_OUT_OF_MEMORY', builderKilledMessage);
};

/** One tool line names the cause; the builder's own stdout is never retained. */
const builderFailureBytes = 2048;

/** The exit status and a bounded, control-free stderr tail of a failed builder exec. */
const builderFailure = (error: Error & { stderr?: string | undefined }) => {
  const exit = exitCode(error);
  const stderr =
    typeof error.stderr === 'string' ? error.stderr.replaceAll(/\p{Cc}+/gu, ' ').trim() : '';
  return (
    (exit === undefined ? '' : ` (exit ${String(exit)})`) +
    (stderr ? ': ' + stderr.slice(-builderFailureBytes) : '')
  );
};

// The stream error carries no stderr, only a Node code and message; keep both, bounded and control-free.
const streamFailureText = (error: unknown) => {
  const code = errorCode(error) ?? '';
  const message = error instanceof Error ? error.message.replaceAll(/\p{Cc}+/gu, ' ').trim() : '';
  const text = [code, message].filter(Boolean).join(' ').slice(0, builderFailureBytes);
  return text ? ': ' + text : '';
};

/**
 * The builder's own process failure. It keeps the exit status and the bounded,
 * control-free stderr in its message but never carries the raw exec error: Node's
 * own message embeds the unstripped stderr, and it would reach the diagnostic
 * receipt beside the stripped copy.
 */
const builderProcessFailure = (error: Error & { stderr?: string | undefined }) => {
  const failure = new Error(
    'The owned preparation builder command failed.' + builderFailure(error),
  );
  const exit = exitCode(error);
  return exit === undefined ? failure : Object.assign(failure, { code: exit });
};

/** Builder refusals written for the user; any other code or unstructured stderr stays generic. */
const publicBuilderCodes = new Set([
  'PREPARATION_LOCAL_SOURCE_INVALID',
  'PREPARATION_LOCAL_SOURCE_TOO_LARGE',
  'PREPARATION_DOWNLOAD_FAILED',
  'PREPARATION_DOWNLOAD_CHECKSUM_MISMATCH',
  'PREPARATION_DOWNLOAD_INVALID',
]);

/** One stderr line as a public builder refusal, or undefined when it is anything else. */
const publicBuilderRefusal = (line: string) => {
  let json: unknown;
  try {
    json = parseJson(line);
  } catch {
    return undefined;
  }
  const refusal = builderRefusalSchema.safeParse(json);
  if (!refusal.success || !publicBuilderCodes.has(refusal.data.error)) {
    return undefined;
  }
  const prefix = `${refusal.data.error}: `;
  return new ChildPodError(
    refusal.data.error,
    refusal.data.message.startsWith(prefix)
      ? refusal.data.message.slice(prefix.length)
      : refusal.data.message,
  );
};

/**
 * The builder's structured `{error, message}` line, when its code is a public one.
 * kubectl may append its own trailer after it, so the last line that parses wins;
 * the builder prefixes its message with the code, which the user sees separately.
 */
const publicBuilderFailure = (stderr: string | undefined) => {
  for (const line of (stderr ?? '').trim().split('\n').reverse()) {
    const refusal = publicBuilderRefusal(line);
    if (refusal) {
      return refusal;
    }
  }
  return undefined;
};

export type BuilderStreamGuard = {
  exit: number;
  code: string;
  subject: string;
};

export type BuilderExec = {
  pod: BuilderPod;
  command: string[];
  input: NodeJS.ReadableStream | string;
  timeout: number;
  truncated?: BuilderStreamGuard;
};

const truncatedFailure = (
  truncated: BuilderStreamGuard,
  error: Error & { stderr?: string | undefined },
) => {
  const stderr =
    typeof error.stderr === 'string'
      ? error.stderr
          .replaceAll(/\p{Cc}+/gu, ' ')
          .trim()
          .slice(-builderFailureBytes)
      : '';
  return new ChildPodError(
    truncated.code,
    `The preparation builder received a truncated ${truncated.subject}` +
      (stderr ? ': ' + stderr : '') +
      '.',
  );
};

/** The failure a nonzero builder exec settles with; exit 137 reads the pod to name its cause. */
const builderExitFailure = (failed: {
  config: ExecutionControllerConfig;
  exec: BuilderExec;
  signal: AbortSignal;
  error: Error & { stderr: string };
}): Error | Promise<Error> => {
  const { config, exec, signal, error } = failed;
  const exit = exitCode(error);
  if (exit === builderRuntimeMissingExit) {
    return new ChildPodError(
      'PREPARATION_BUILDER_RUNTIME_MISSING',
      `The preparation builder image lacks the sealed Malm runtime manifest at ${builderManifestPath}.`,
    );
  }
  if (exit === builderKilledExit) {
    return builderKilledCause(config, exec.pod, signal);
  }
  if (exec.truncated && exit === exec.truncated.exit) {
    return truncatedFailure(exec.truncated, error);
  }
  return publicBuilderFailure(error.stderr) ?? builderProcessFailure(error);
};

const builderExecArgs = (config: ExecutionControllerConfig, exec: BuilderExec) => [
  ...controllerKubectlArgs(config),
  '-n',
  exec.pod.namespace,
  'exec',
  '-i',
  'pod/' + exec.pod.name,
  '-c',
  'buildkitd',
  '--',
  '/bin/sh',
  '-c',
  'test "$MALM_RUNTIME_POD_UID" = "$1" || exit 126; shift; exec "$@"',
  'sh',
  exec.pod.uid,
  ...exec.command,
];

export const runBuilderCommand = (
  config: ExecutionControllerConfig,
  exec: BuilderExec,
  signal: AbortSignal,
) => {
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    // A stdin failure is only the cause when the builder itself exited cleanly:
    // an early exit closes stdin, and that EPIPE must not hide the real failure.
    let streamFailure: { error: unknown } | undefined;
    const recordStreamFailure = (error: unknown) => {
      streamFailure ??= { error };
    };
    const child = execFile(
      config.CONTROLLER_KUBECTL,
      builderExecArgs(config, exec),
      {
        env: controllerChildEnvironment(config),
        maxBuffer: 1024 ** 2,
        timeout: exec.timeout,
        killSignal: 'SIGKILL',
        signal,
      },
      (execError, stdout, stderr) => {
        if (execError) {
          // The callback form hands stderr over as its own argument, never on the error.
          const error = Object.assign(execError, { stderr });
          const failure = builderExitFailure({ config, exec, signal, error });
          if (failure instanceof Promise) {
            void failure.then(reject);
          } else {
            reject(failure);
          }
        } else if (streamFailure) {
          reject(
            new Error(
              'Could not stream the sealed runtime base to its builder' +
                streamFailureText(streamFailure.error) +
                '.',
              { cause: streamFailure.error },
            ),
          );
        } else {
          resolve(stdout);
        }
      },
    );
    const stdin = child.stdin;
    if (!stdin) {
      child.kill('SIGKILL');
      reject(new Error('The owned preparation builder has no input stream.'));
    } else if (typeof exec.input === 'string') {
      stdin.once('error', recordStreamFailure);
      stdin.end(exec.input);
    } else {
      void pipeline(exec.input, stdin, { signal }).catch(recordStreamFailure);
    }
  });
};
