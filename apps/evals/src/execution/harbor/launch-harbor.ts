import { spawn } from 'node:child_process';
import { copyFile, writeFile } from 'node:fs/promises';
import { v4 as randomUUID } from 'uuid';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { redactSecrets } from '@malm/contracts';
import type { JsonValue } from '@malm/contracts';
import type { TrialRecord } from '@malm/eval-contracts';
import { evaluationRuntimeFile } from '../../runtime-file.ts';
import { RuntimeExitError } from '../errors.ts';
import { harborPython } from '../check-readiness.ts';
import { createTrialLifecycleRecorder } from './record-trial-lifecycle.ts';
import { readHostRequests } from './handoff/read-host-requests.ts';

const harborStderrLimit = 8 * 1024;
// The detail is embedded in a message the error layer cuts at 512 chars from the head.
const harborFailureLimit = 300;
const harborNoise = /LiteLLM.*model cost map/iu;
const runtimeFiles: [string, string][] = [
  ['execution/connections/files.mjs', 'connection-files.mjs'],
  ['execution/proxies/mcp-forwarder.mjs', 'mcp-forwarder.mjs'],
  ['execution/proxies/http-mcp-forwarder.mjs', 'http-mcp-forwarder.mjs'],
  ['execution/harbor/harbor-launcher.py', 'harbor-launcher.py'],
  ['execution/harbor/harbor-assignment.py', 'harbor-assignment.py'],
  ['execution/harbor/harbor-kubernetes-environment.py', 'harbor-kubernetes-environment.py'],
  ['execution/harbor/harbor-e2b-environment.py', 'harbor-e2b-environment.py'],
  ['execution/harbor/harbor-model-gateway.py', 'harbor-model-gateway.py'],
  ['execution/harbor/handoff/harbor-task-handoff.py', 'harbor-task-handoff.py'],
  ['execution/harbor/harbor-agents.py', 'harbor-agents.py'],
  ['agents/codex/mcp-readiness.mjs', 'codex-mcp-readiness.mjs'],
];

type HarborLaunchInput = {
  directory: string;
  workspaceDirectory: string;
  environment: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  trialIds?: string[];
  agentIndexes?: number[];
  redactValues?: readonly string[];
  handleRequest: (value: JsonValue, requestId: string) => Promise<JsonValue>;
  cancelRequests: (error: Error) => void;
  onTrialStart?: (value: JsonValue) => Promise<JsonValue>;
  onTrialCompleted?: (trial: TrialRecord) => Promise<void>;
};

/** One bounded, control-free, redacted line naming why the Harbor process exited. */
export const harborExitDetail = (
  code: number | string | null,
  stderr: string,
  secrets: readonly string[] = [],
) => {
  const tail = redactSecrets(stderr, secrets)
    .split('\n')
    .filter((line) => !harborNoise.test(line))
    .join('\n')
    .replaceAll(/\p{Cc}+/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .slice(-harborFailureLimit);
  return 'runtime job exited ' + String(code ?? 'unknown') + (tail ? ': ' + tail : '');
};

const copyRuntimeFiles = async (directory: string) => {
  for (const [source, name] of runtimeFiles) {
    await copyFile(evaluationRuntimeFile(source), join(directory, name));
  }
};

/** Spawn Harbor and keep only a bounded tail of its stderr for failure details. */
const startHarbor = (directory: string, environment: NodeJS.ProcessEnv) => {
  const child = spawn(harborPython(), [join(directory, 'harbor-launcher.py'), directory], {
    env: {
      ...environment,
      PYTHONUNBUFFERED: '1',
      // The runtime has no egress; never fetch the model cost map.
      LITELLM_LOCAL_MODEL_COST_MAP: 'True',
    },
    // FD 3 is a private duplex event/acknowledgement channel. Harbor logs cannot
    // become lifecycle messages, and no resolved credentials travel in events.
    stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
  });
  // The controller reads this process's stderr after the job exits, so keep a
  // bounded tail of Harbor's own diagnostic instead of discarding it.
  let harborStderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    harborStderr = (harborStderr + chunk).slice(-harborStderrLimit);
  });
  const closed = new Promise<number | string | null>((resolve, reject) => {
    child.once('error', () => {
      reject(
        new Error(
          'The runtime could not start. Check the configured Python executable and the runtime installation, then retry.',
        ),
      );
    });
    // A null code means the runtime was killed; name the signal instead of "unknown".
    child.once('close', (code, signal) => {
      resolve(code ?? signal);
    });
  });
  return { child, closed, stderr: () => harborStderr };
};

/** Record the running launcher so a later recovery can find and stop it. */
const recordLauncherOwner = async (workspaceDirectory: string, pid: number | undefined) => {
  if (!pid) {
    return;
  }
  await writeFile(
    join(workspaceDirectory, 'execution/launcher-owner.json'),
    JSON.stringify({
      version: 1,
      pid,
      owner_id: randomUUID(),
      created_at: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
};

/** Read Harbor's lifecycle events, stopping the runtime on a malformed event. */
const openLifecycle = (
  child: ReturnType<typeof startHarbor>['child'],
  recordEvent: Awaited<ReturnType<typeof createTrialLifecycleRecorder>>,
  input: HarborLaunchInput,
) => {
  const channel = child.stdio[3];
  const abort = () => {
    // SIGTERM lets Harbor stop the sandbox and record the cancel; it ignores
    // SIGINT for minutes on a blocked command.
    child.kill('SIGTERM');
  };
  const consume = async () => {
    if (!(channel instanceof Duplex)) {
      throw new Error(
        'The runtime lifecycle pipe could not be opened. No reliable trial status can be recorded.',
      );
    }
    await readHostRequests(
      channel,
      recordEvent,
      input.handleRequest,
      (error) => {
        input.cancelRequests(error);
        abort();
      },
      input.onTrialStart,
    );
  };
  // Attach rejection handlers immediately. A bad event stops Harbor, but we
  // still await process cleanup and every pending write before finalization.
  const events = consume().catch((error) => {
    channel?.destroy();
    abort();
    throw error;
  });
  return { abort, events };
};

/** A rejected process or lifecycle stream means no reliable trial status was recorded. */
const settledExitValue = (
  finished: [PromiseSettledResult<number | string | null>, PromiseSettledResult<void>],
) => {
  const [exit, stream] = finished;
  if (exit.status === 'rejected') {
    throw exit.reason;
  }
  if (stream.status === 'rejected') {
    throw stream.reason;
  }
  return exit.value;
};

const requireExitSuccess = (
  code: number | string | null,
  stderr: string,
  secrets: readonly string[] = [],
) => {
  if (code === 0) {
    return;
  }
  const detail = harborExitDetail(code, stderr, secrets);
  // Keep one line the controller can read from the runtime's stderr when a
  // claimed attempt leaves the runtime phase without a launch request.
  process.stderr.write(detail + '\n');
  throw new RuntimeExitError(
    'The runtime exited unsuccessfully (' +
      detail +
      '). Inspect the saved runtime evidence and trial records for the cause; unfinished trials will be marked explicitly.',
  );
};

const awaitHarbor = async (
  input: HarborLaunchInput,
  harbor: ReturnType<typeof startHarbor>,
  lifecycle: ReturnType<typeof openLifecycle>,
): Promise<'completed' | 'cancelled'> => {
  const finished = Promise.allSettled([harbor.closed, lifecycle.events]);
  input.signal?.addEventListener('abort', lifecycle.abort, { once: true });
  if (input.signal?.aborted) {
    lifecycle.abort();
  }
  try {
    await recordLauncherOwner(input.workspaceDirectory, harbor.child.pid);
    const code = settledExitValue(await finished);
    if (input.signal?.aborted) {
      return 'cancelled';
    }
    requireExitSuccess(code, harbor.stderr(), input.redactValues);
    return 'completed';
  } catch (error) {
    lifecycle.abort();
    await finished;
    throw error;
  } finally {
    input.signal?.removeEventListener('abort', lifecycle.abort);
  }
};

export const launchHarbor = async (
  input: HarborLaunchInput,
): Promise<'completed' | 'cancelled'> => {
  if (input.signal?.aborted) {
    return 'cancelled';
  }
  await copyRuntimeFiles(input.directory);
  const recordEvent = await createTrialLifecycleRecorder(
    input.workspaceDirectory,
    input.trialIds,
    input.agentIndexes,
    input.onTrialCompleted,
  );
  const harbor = startHarbor(input.directory, input.environment);
  return awaitHarbor(input, harbor, openLifecycle(harbor.child, recordEvent, input));
};
