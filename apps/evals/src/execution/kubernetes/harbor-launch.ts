import { spawn } from 'node:child_process';
import { chmod, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import type { HarborLaunchFrame } from './harbor-launch.schema.ts';

/** What one connection runs; the client never chooses it. */
export type HarborLaunchCommand = { file: string; args: string[] };

/** Only these names reach a run: no credential the sidecar may hold beyond its cluster address. */
const inheritedEnvironment = [
  'PATH',
  'HOME',
  'KUBERNETES_SERVICE_HOST',
  'KUBERNETES_SERVICE_PORT',
  'MALM_RUNTIME_POD_UID',
  'MALM_RUNTIME_NODE_NAME',
  'MALM_RUNTIME_NAMESPACE',
];

const runEnvironment = () =>
  Object.fromEntries(
    inheritedEnvironment.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );

const killGroup = (pid: number | undefined) => {
  try {
    if (pid) {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    /* The group has already exited. */
  }
};

/**
 * One connection is one run. Bytes from the client are the run's stdin. The
 * server answers with JSON lines: `{"stdout": text}`, `{"stderr": text}` and
 * a final `{"exit": code}`. A Unix socket cannot tell a half-close from a
 * dropped client, so any end of the client's side kills the run's process group.
 */
const serveConnection = (socket: Socket, command: HarborLaunchCommand, runs: Set<number>) => {
  const child = spawn(command.file, command.args, {
    env: runEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });
  const pid = child.pid;
  if (pid) {
    runs.add(pid);
  }
  let exited = false;
  const send = (frame: HarborLaunchFrame) => {
    if (!socket.destroyed) {
      socket.write(JSON.stringify(frame) + '\n');
    }
  };
  for (const [output, name] of [
    [child.stdout, 'stdout'],
    [child.stderr, 'stderr'],
  ] as const) {
    const decoder = new StringDecoder('utf8');
    const forward = (value: string) => {
      if (value) {
        send(name === 'stdout' ? { stdout: value } : { stderr: value });
      }
    };
    output.on('data', (data: Buffer) => {
      forward(decoder.write(data));
    });
    output.once('end', () => {
      forward(decoder.end());
    });
  }
  child.stdin.on('error', () => undefined);
  socket.on('data', (data: Buffer) => {
    child.stdin.write(data);
  });
  socket.on('error', () => socket.destroy());
  socket.once('close', () => {
    if (!exited) {
      killGroup(pid);
    }
  });
  child.once('error', () => socket.destroy());
  // A descendant may still hold the run's pipes, and 'close' waits for them:
  // kill the group as soon as the run itself exits.
  child.once('exit', () => {
    exited = true;
    killGroup(pid);
  });
  child.once('close', (code: number | null) => {
    if (pid) {
      runs.delete(pid);
    }
    send({ exit: code });
    socket.end();
  });
};

/** Listens on the shared work directory's socket and runs `command` once per connection. */
export const listenHarborLaunch = async (
  socketPath: string,
  command: HarborLaunchCommand,
): Promise<{ server: Server; stop: () => void }> => {
  const runs = new Set<number>();
  // The shared emptyDir outlives a sidecar restart, and so does its old socket.
  await rm(socketPath, { force: true });
  const server = createServer((socket) => {
    serveConnection(socket, command, runs);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  // A failed accept must not end the server and every run it holds.
  server.on('error', (error) => {
    console.error('Harbor launch server could not accept a connection:', error.message);
  });
  await chmod(socketPath, 0o660);
  return {
    server,
    stop: () => {
      server.close();
      for (const pid of runs) {
        killGroup(pid);
      }
    },
  };
};
