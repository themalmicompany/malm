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
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(-harborFailureLimit);
  return 'runtime job exited ' + String(code ?? 'unknown') + (tail ? ': ' + tail : '');
};

export const launchHarbor = async (input: {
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
}): Promise<'completed' | 'cancelled'> => {
  if (input.signal?.aborted) {
    return 'cancelled';
  }
  const runtimeFiles: [string, string][] = [
    ['execution/connections/files.mjs', 'connection-files.mjs'],
    ['execution/proxies/mcp-forwarder.mjs', 'mcp-forwarder.mjs'],
    ['execution/proxies/http-mcp-forwarder.mjs', 'http-mcp-forwarder.mjs'],
    ['execution/harbor/harbor-launcher.py', 'harbor-launcher.py'],
    ['execution/harbor/harbor-assignment.py', 'harbor-assignment.py'],
    ['execution/harbor/harbor-kubernetes-environment.py', 'harbor-kubernetes-environment.py'],
    ['execution/harbor/harbor-model-gateway.py', 'harbor-model-gateway.py'],
    ['execution/harbor/handoff/harbor-task-handoff.py', 'harbor-task-handoff.py'],
    ['execution/harbor/harbor-agents.py', 'harbor-agents.py'],
    ['agents/codex/mcp-readiness.mjs', 'codex-mcp-readiness.mjs'],
  ];
  for (const [source, name] of runtimeFiles) {
    await copyFile(evaluationRuntimeFile(source), join(input.directory, name));
  }
  const recordEvent = await createTrialLifecycleRecorder(
    input.workspaceDirectory,
    input.trialIds,
    input.agentIndexes,
    input.onTrialCompleted,
  );
  const child = spawn(
    harborPython(),
    [join(input.directory, 'harbor-launcher.py'), input.directory],
    {
      env: {
        ...input.environment,
        PYTHONUNBUFFERED: '1',
        // The runtime has no egress; never fetch the model cost map.
        LITELLM_LOCAL_MODEL_COST_MAP: 'True',
      },
      // FD 3 is a private duplex event/acknowledgement channel. Harbor logs cannot
      // become lifecycle messages, and no resolved credentials travel in events.
      stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
    },
  );
  // The controller reads this process's stderr after the job exits, so keep a
  // bounded tail of Harbor's own diagnostic instead of discarding it.
  let harborStderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    harborStderr = (harborStderr + chunk).slice(-harborStderrLimit);
  });
  const abort = () => {
    child.kill('SIGINT');
  };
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
  const channel = child.stdio[3];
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
  const finished = Promise.allSettled([closed, events]);
  input.signal?.addEventListener('abort', abort, { once: true });
  if (input.signal?.aborted) {
    abort();
  }
  try {
    if (child.pid) {
      await writeFile(
        join(input.workspaceDirectory, 'execution/launcher-owner.json'),
        JSON.stringify({
          version: 1,
          pid: child.pid,
          owner_id: randomUUID(),
          created_at: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
    }
    const [exit, stream] = await finished;
    if (exit.status === 'rejected') {
      throw exit.reason;
    }
    if (stream.status === 'rejected') {
      throw stream.reason;
    }
    if (input.signal?.aborted) {
      return 'cancelled';
    }
    if (exit.value !== 0) {
      const detail = harborExitDetail(exit.value, harborStderr, input.redactValues ?? []);
      // Keep one line the controller can read from the runtime's stderr when a
      // claimed attempt leaves the runtime phase without a launch request.
      process.stderr.write(detail + '\n');
      throw new RuntimeExitError(
        'The runtime exited unsuccessfully (' +
          detail +
          '). Inspect the saved runtime evidence and trial records for the cause; unfinished trials will be marked explicitly.',
      );
    }
    return 'completed';
  } catch (error) {
    abort();
    await finished;
    throw error;
  } finally {
    input.signal?.removeEventListener('abort', abort);
  }
};
