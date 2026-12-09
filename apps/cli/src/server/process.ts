import { spawn } from 'node:child_process';
import type { z } from 'zod';
import type { processResultSchema } from './server.schema.ts';

const maximumCapturedBytes = 4 * 1024 ** 2;
const forwardedSignals = ['SIGINT', 'SIGTERM'] as const;

/** The signal surface `streamProcess` listens on; injectable so tests avoid the real process. */
export type SignalSource = {
  once(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  removeListener(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
};

/** The child surface `streamProcess` uses; injectable so tests avoid a real process. */
export type StreamChild = {
  kill(signal: 'SIGINT' | 'SIGTERM'): boolean;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: (code: number | null) => void): unknown;
};

export type SpawnStreamChild = (
  command: string,
  args: string[],
  options: { stdio: ['ignore', 'inherit', 'inherit'] },
) => StreamChild;

/**
 * Spawn one command with its output attached to this terminal, so long output
 * streams instead of being buffered. SIGINT and SIGTERM are forwarded to the
 * child, so a Ctrl-C or a kill of this CLI stops the container rather than
 * leaving it running. A child killed by either signal is a clean stop.
 */
export const streamProcess = (
  argv: string[],
  dependencies: {
    spawn?: SpawnStreamChild;
    signals?: SignalSource;
  } = {},
): Promise<number> => {
  const [command, ...args] = argv;
  if (!command) {
    throw new Error('A process needs a command.');
  }
  const spawnChild: SpawnStreamChild = dependencies.spawn ?? spawn;
  const signals = dependencies.signals ?? process;
  return new Promise((resolve, reject) => {
    const child = spawnChild(command, args, {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    let forwarded = false;
    const listeners = forwardedSignals.map((signal) => {
      const listener = () => {
        forwarded = true;
        child.kill(signal);
      };
      signals.once(signal, listener);
      return [signal, listener] as const;
    });
    const cleanup = () => {
      for (const [signal, listener] of listeners) {
        signals.removeListener(signal, listener);
      }
    };
    child.once('error', (error) => {
      cleanup();
      reject(error);
    });
    child.once('close', (code) => {
      cleanup();
      // Once this CLI forwarded a stop signal, the child's non-zero status (or
      // the signal the shell reports) is the expected interrupt, not a failure.
      resolve(forwarded ? 0 : (code ?? 1));
    });
  });
};

/**
 * Spawn one command with an argument array (never a shell) and capture its
 * output. `input` is written to stdin, so a manifest with key material never
 * reaches argv; it stays a pipe.
 */
export const runProcess = async (
  argv: string[],
  options: { cwd?: string; input?: string; signal?: AbortSignal } = {},
): Promise<z.infer<typeof processResultSchema>> => {
  const [command, ...args] = argv;
  if (!command) {
    throw new Error('A process needs a command.');
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      signal: options.signal,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (options.input !== undefined) {
      // A tool that exits before reading stdin closes the pipe; that EPIPE is
      // reported through the exit code and captured stderr, not a crash.
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(options.input);
    }
    let stdout = '';
    let stderr = '';
    const append = (current: string, chunk: Buffer): string =>
      current.length >= maximumCapturedBytes
        ? current
        : current + chunk.toString('utf8').slice(0, maximumCapturedBytes - current.length);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    child.once('error', reject);
    child.once('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
};
