import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, expect, test } from 'vitest';
import { listenHarborLaunch } from './harbor-launch.ts';
import type { HarborLaunchCommand } from './harbor-launch.ts';
import { harborLaunchFrameSchema } from './harbor-launch.schema.ts';
import type { HarborLaunchFrame } from './harbor-launch.schema.ts';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

// Short base path: Unix socket paths are limited to about 100 bytes.
const launch = async (script: string) => {
  const directory = await mkdtemp('/tmp/hl-');
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const socketPath = join(directory, 'harbor.sock');
  const command: HarborLaunchCommand = { file: process.execPath, args: ['-e', script] };
  const server = await listenHarborLaunch(socketPath, command);
  cleanups.push(server.stop);
  return socketPath;
};

const open = async (socketPath: string) => {
  const socket = connect(socketPath);
  await new Promise((resolve) => socket.once('connect', resolve));
  const frames: HarborLaunchFrame[] = [];
  const lines = createInterface({ input: socket });
  lines.on('line', (line) => frames.push(harborLaunchFrameSchema.parse(JSON.parse(line))));
  const closed = new Promise((resolve) => socket.once('close', resolve));
  return { socket, frames, closed };
};

const text = (frames: HarborLaunchFrame[], name: 'stdout' | 'stderr') =>
  frames.map((frame) => (name in frame ? String(Object.values(frame)[0]) : '')).join('');

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a connection feeds stdin, frames stdout and stderr, and ends with the exit code', async () => {
  const socketPath = await launch(
    "process.stdin.once('data',d=>{process.stdout.write('got '+d);process.stderr.write('warn');process.exitCode=3;process.stdin.destroy()})",
  );
  const run = await open(socketPath);
  run.socket.write('hello\n');
  await run.closed;
  expect({
    stdout: text(run.frames, 'stdout'),
    stderr: text(run.frames, 'stderr'),
    last: run.frames.at(-1),
  }).toStrictEqual({ stdout: 'got hello\n', stderr: 'warn', last: { exit: 3 } });
});

test('a run inherits only its allowed environment names', async () => {
  process.env['HARBOR_LAUNCH_TEST_SECRET'] = 'leak';
  cleanups.push(() => {
    delete process.env['HARBOR_LAUNCH_TEST_SECRET'];
  });
  const socketPath = await launch("process.stdout.write(Object.keys(process.env).join(' '))");
  const run = await open(socketPath);
  await run.closed;
  const names = text(run.frames, 'stdout').split(' ');
  // macOS adds its own text-encoding name to every process.
  expect(names.filter((name) => name !== '__CF_USER_TEXT_ENCODING').sort()).toStrictEqual(
    ['HOME', 'PATH'].filter((name) => process.env[name] !== undefined),
  );
});

test('a dropped connection kills the run and the processes it started', async () => {
  const socketPath = await launch(
    "const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});process.stdout.write(String(c.pid)+'\\n');setInterval(()=>{},1000)",
  );
  const run = await open(socketPath);
  await expect.poll(() => text(run.frames, 'stdout').endsWith('\n')).toBe(true);
  const grandchild = Number(text(run.frames, 'stdout'));
  expect(alive(grandchild)).toBe(true);
  run.socket.destroy();
  await expect.poll(() => alive(grandchild)).toBe(false);
});

test('a run that exits ends its connection even when a descendant holds its output', async () => {
  const socketPath = await launch(
    "require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'}).unref();process.exitCode=4",
  );
  const run = await open(socketPath);
  await run.closed;
  expect(run.frames).toStrictEqual([{ exit: 4 }]);
});

test('a stale socket left by an earlier sidecar does not block the server', async () => {
  const directory = await mkdtemp('/tmp/hl-');
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const socketPath = join(directory, 'harbor.sock');
  await writeFile(socketPath, '');
  const server = await listenHarborLaunch(socketPath, {
    file: process.execPath,
    args: ['-e', 'process.exit(0)'],
  });
  cleanups.push(server.stop);
  const run = await open(socketPath);
  await run.closed;
  expect(run.frames).toStrictEqual([{ exit: 0 }]);
});
