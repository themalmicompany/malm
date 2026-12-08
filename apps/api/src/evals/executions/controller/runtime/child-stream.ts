import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerChildEnvironment } from '../control.ts';
import type { BoundedChildInput } from './child-input.ts';

/** The live stream of one bounded child and what it has framed so far. */
export type ChildStream = {
  child: ChildProcessWithoutNullStreams;
  failure: Error | undefined;
  stopping: boolean;
  stdout: string;
  stderr: string;
  partial: string;
  ready: boolean;
  handlers: Set<Promise<void>>;
  stop: () => void;
};

/** How the controller proves and feeds the child on the other end of the stream. */
export type ChildFraming = {
  /** A pod child writes plain output; a compute runtime speaks controller frames. */
  pod: boolean;
  /** Capture and pod children receive one invocation and then end of input. */
  singleShot: boolean;
  greeting: string | undefined;
  invocation: object | undefined;
  dispatch: BoundedChildInput['dispatch'];
  observe: BoundedChildInput['observe'];
  signal: AbortSignal;
};

/** Spawns the exec session; an abort only disconnects the stream. */
export const spawnChildStream = (
  config: ExecutionControllerConfig,
  args: string[],
  options: { ready: boolean; signal: AbortSignal },
) => {
  const child = spawn(config.CONTROLLER_KUBECTL, args, {
    env: controllerChildEnvironment(config),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stream: ChildStream = {
    child,
    failure: undefined,
    stopping: false,
    stdout: '',
    stderr: '',
    partial: '',
    ready: options.ready,
    handlers: new Set<Promise<void>>(),
    stop: () => {
      if (stream.stopping) {
        return;
      }
      stream.stopping = true;
      // Disconnect the stream. The retained pod still needs its original stop proof.
      child.kill('SIGTERM');
    },
  };
  options.signal.addEventListener('abort', stream.stop, { once: true });
  if (options.signal.aborted) {
    stream.stop();
  }
  return stream;
};

const acceptGreeting = (stream: ChildStream, framing: ChildFraming, line: string) => {
  if (line !== framing.greeting) {
    throw new Error(
      framing.pod
        ? 'Child pod stream belongs to a different pod or release.'
        : 'Compute runtime stream belongs to a different pod or release.',
    );
  }
  framing.signal.throwIfAborted();
  stream.ready = true;
  const invocation = JSON.stringify(framing.invocation) + '\n';
  if (framing.singleShot) {
    stream.child.stdin.end(invocation);
  } else {
    stream.child.stdin.write(invocation);
  }
};

const dispatchRequest = (stream: ChildStream, framing: ChildFraming, line: string) => {
  const { dispatch } = framing;
  if (!dispatch) {
    throw new Error('Runtime has no controller channel.');
  }
  const handler = dispatch(line.slice('request '.length))
    .then((reply) => {
      if (!stream.failure && !stream.child.stdin.destroyed) {
        stream.child.stdin.write(JSON.stringify(reply) + '\n');
      }
    })
    .catch((error: unknown) => {
      stream.failure ??= error instanceof Error ? error : new Error('Runtime coordination failed.');
      stream.stop();
    });
  stream.handlers.add(handler);
  void handler.then(() => stream.handlers.delete(handler));
};

/** Which controller frame a runtime line is; frames end once the result arrives. */
const runtimeFrameKind = (stream: ChildStream, line: string) => {
  if (stream.stdout) {
    return undefined;
  }
  if (line.startsWith('telemetry ') && Buffer.byteLength(line) <= 1024) {
    return 'telemetry';
  }
  if (line.startsWith('request ') && Buffer.byteLength(line) <= 65536) {
    return 'request';
  }
  if (line.startsWith('result ') && stream.handlers.size === 0) {
    return 'result';
  }
  return undefined;
};

const acceptRuntimeFrame = (stream: ChildStream, framing: ChildFraming, line: string) => {
  switch (runtimeFrameKind(stream, line)) {
    case 'telemetry':
      try {
        framing.observe?.(line.slice('telemetry '.length));
      } catch {
        /* Monitoring cannot change execution authority. */
      }
      return;
    case 'request':
      dispatchRequest(stream, framing, line);
      return;
    case 'result':
      stream.stdout = line.slice('result '.length);
      return;
    case undefined:
      throw new Error('Unexpected runtime controller frame.');
  }
};

const acceptLine = (stream: ChildStream, framing: ChildFraming, line: string) => {
  if (!stream.ready) {
    acceptGreeting(stream, framing, line);
  } else if (framing.pod) {
    stream.stdout += line + '\n';
  } else {
    acceptRuntimeFrame(stream, framing, line);
  }
};

const acceptOutput = (stream: ChildStream, framing: ChildFraming, value: string) => {
  stream.partial += value;
  for (
    let newline = stream.partial.indexOf('\n');
    newline >= 0;
    newline = stream.partial.indexOf('\n')
  ) {
    const line = stream.partial.slice(0, newline);
    stream.partial = stream.partial.slice(newline + 1);
    acceptLine(stream, framing, line);
  }
};

/** Frames stdout, collects stderr and stops the child on the first invalid output. */
export const attachChildFraming = (stream: ChildStream, framing: ChildFraming) => {
  for (const [output, write] of [
    [
      stream.child.stdout,
      (value: string) => {
        acceptOutput(stream, framing, value);
      },
    ],
    [
      stream.child.stderr,
      (value: string) => {
        stream.stderr += value;
      },
    ],
  ] as const) {
    const decoder = new StringDecoder('utf8');
    output.on('data', (data: Buffer) => {
      if (stream.failure) {
        return;
      }
      try {
        write(decoder.write(data));
      } catch (error) {
        stream.failure ??= error instanceof Error ? error : new Error('Invalid runtime output.');
        stream.stop();
      }
    });
  }
  stream.child.stdin.on('error', () => {
    stream.failure ??= new Error('Runtime invocation transfer failed.');
    stream.stop();
  });
};

/** Waits for the exec session to close with a complete frame and no pending request. */
export const waitForChildStream = async (stream: ChildStream) => {
  const code = await new Promise<number | null>((resolve, reject) => {
    stream.child.once('error', reject);
    stream.child.once('close', resolve);
  });
  if (!stream.ready || stream.partial || stream.handlers.size > 0) {
    throw new Error('Runtime closed with an incomplete controller frame or pending request.');
  }
  if (stream.failure) {
    throw stream.failure;
  }
  return code;
};
