import { expect, test, vi } from 'vitest';
import { PassThrough, Writable } from 'node:stream';
import { errorCode, exitCode } from '@malm/os-compat';

vi.mock('node:child_process', async (importOriginal) =>
  (await import('./builder-host.fixture.ts')).childProcessDouble(await importOriginal()),
);
vi.mock('../control.ts', async () => (await import('./builder-host.fixture.ts')).controlDouble());
vi.mock('../runtime/child.ts', async () =>
  (await import('./builder-host.fixture.ts')).childDouble(),
);
vi.mock('../runtime/child-pod.ts', async () =>
  (await import('./builder-host.fixture.ts')).childPodDouble(),
);
vi.mock('node:fs/promises', async (importOriginal) =>
  (await import('./builder-host.fixture.ts')).filesDouble(await importOriginal()),
);

import { builderBaseCommand, builderRuntimeCommand } from './builder-commands.ts';
import { runBuilderCommand } from './builder-exec.ts';
import { config } from './builder.fixture.ts';
import { replyToBuilderExec } from './builder-host.fixture.ts';

test('a builder image without the runtime manifest surfaces a stable failure code', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  replyToBuilderExec((_args, callback) => {
    callback(Object.assign(new Error('command failed'), { code: 125 }), '');
    return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
  });
  const error = await runBuilderCommand(
    config,
    {
      pod,
      command: builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
      input: JSON.stringify({}),
      timeout: 30000,
    },
    new AbortController().signal,
  ).catch((reason: unknown) => reason);
  expect(error).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_BUILDER_RUNTIME_MISSING',
  });
});

test('a builder killed with exit 137 surfaces a stable out-of-memory code and a next step', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  replyToBuilderExec((_args, callback) => {
    callback(Object.assign(new Error('command failed'), { code: 137 }), '');
    return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
  });
  const error = await runBuilderCommand(
    config,
    {
      pod,
      command: builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
      input: JSON.stringify({}),
      timeout: 30000,
    },
    new AbortController().signal,
  ).catch((reason: unknown) => reason);
  expect(error).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_OUT_OF_MEMORY',
    message:
      'The preparation builder was killed (exit 137), most likely for running out of memory while installing the package. Retry setup; if it repeats, the package needs more memory than the builder is given, so ask the Malm operator to raise the preparation memory.',
  });
});

test('a builder exit 137 from a disk eviction surfaces a stable disk code, not out of memory', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  const evicted = {
    metadata: { uid: 'uid-123' },
    status: {
      phase: 'Failed',
      reason: 'Evicted',
      message: 'The node was low on resource: ephemeral-storage. ',
    },
  };
  const calls: string[][] = [];
  replyToBuilderExec((args, callback) => {
    calls.push(args.slice(0, 4));
    if (args.includes('get')) {
      // Mocked execFile has no promisify.custom, so promisify resolves this second argument.
      callback(null, { stdout: JSON.stringify(evicted), stderr: '' });
    } else {
      callback(Object.assign(new Error('command failed'), { code: 137 }), '');
    }
    return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
  });
  const error = await runBuilderCommand(
    config,
    {
      pod,
      command: builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
      input: JSON.stringify({}),
      timeout: 30000,
    },
    new AbortController().signal,
  ).catch((reason: unknown) => reason);
  expect(error).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_DISK_EXHAUSTED',
    message:
      'The preparation builder was evicted because the server ran low on disk while building the image. Free disk on the machine that runs the Malm server, then retry setup.',
  });
  expect(calls).toStrictEqual([
    ['-n', 'malm-builder', 'exec', '-i'],
    ['-n', 'malm-builder', 'get', 'pod'],
  ]);
});

test('any other builder exit keeps its exit and bounded stderr detail', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  replyToBuilderExec((_args, callback) => {
    callback(
      Object.assign(new Error('command failed'), { code: 1 }),
      '',
      `${'x'.repeat(2000)}\n\u001b[31mbuilder stderr tail`,
    );
    return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
  });
  const error = await runBuilderCommand(
    config,
    {
      pod,
      command: builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
      input: JSON.stringify({}),
      timeout: 30000,
    },
    new AbortController().signal,
  ).catch((reason: unknown) => reason);
  const message = error instanceof Error ? error.message : '';
  expect(message).toMatch(
    /^The owned preparation builder command failed\. \(exit 1\): [\s\S]*builder stderr tail$/u,
  );
  expect(message).not.toContain('\u001b');
  expect(message.length).toBeLessThan(2200);
  expect(exitCode(error)).toBe(1);
  // The raw exec error is never the cause: its message embeds the unstripped stderr.
  expect(error instanceof Error ? error.cause : undefined).toBeUndefined();
});

/** A builder stdin that fails the way a closed remote pipe does. */
const closedStdin = () =>
  new Writable({
    write(_chunk, _encoding, done) {
      done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    },
  });

const failBuilderWith = async (stderr: string) => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  replyToBuilderExec((_args, callback) => {
    callback(Object.assign(new Error('command failed'), { code: 1 }), '', stderr);
    return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
  });
  return runBuilderCommand(
    config,
    {
      pod,
      command: builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
      input: JSON.stringify({}),
      timeout: 30000,
    },
    new AbortController().signal,
  ).catch((reason: unknown) => reason);
};

test('a builder refusal with a public code reaches the user with its own code and message', async () => {
  const message =
    'Expected a raw 64-bit Linux ELF executable (starts with 0x7f ELF), got a script.';
  // The real builder prefixes the message with its code; kubectl appends its own trailer.
  const error = await failBuilderWith(
    JSON.stringify({
      error: 'PREPARATION_LOCAL_SOURCE_INVALID',
      message: `PREPARATION_LOCAL_SOURCE_INVALID: ${message}`,
    }) + '\ncommand terminated with exit code 1\n',
  );
  expect(error).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    message,
  });
});

test.each([
  ['an unknown code', JSON.stringify({ error: 'PREPARATION_FAILED', message: 'internal detail' })],
  ['unstructured stderr', 'Error: secret internal detail'],
])('%s from the builder stays a generic failure', async (_name, stderr) => {
  const error = await failBuilderWith(stderr);
  expect(error).not.toMatchObject({ name: 'ChildPodError' });
  expect(error instanceof Error ? error.message : '').toMatch(
    /^The owned preparation builder command failed\. \(exit 1\)/u,
  );
});

test('a builder exit while the base is still streaming keeps its exit and stderr', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  replyToBuilderExec((_args, callback) => {
    setImmediate(() => {
      callback(
        Object.assign(new Error('Command failed'), { code: 126 }),
        '',
        'the preparation builder pod UID differs',
      );
    });
    return { stdin: closedStdin(), kill: vi.fn() };
  });
  const input = new PassThrough();
  const pending = runBuilderCommand(
    config,
    {
      pod,
      command: builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
      input: input,
      timeout: 30000,
    },
    new AbortController().signal,
  );
  input.write('the sealed runtime base');
  const error = await pending.catch((reason: unknown) => reason);
  expect(exitCode(error)).toBe(126);
  expect(error instanceof Error ? error.message : '').toBe(
    'The owned preparation builder command failed. (exit 126): the preparation builder pod UID differs',
  );
});

test('a stream failure after a clean builder exit is the reported failure', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  replyToBuilderExec((_args, callback) => {
    setImmediate(() => {
      callback(null, '');
    });
    return { stdin: closedStdin(), kill: vi.fn() };
  });
  const input = new PassThrough();
  const pending = runBuilderCommand(
    config,
    {
      pod,
      command: builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2),
      input: input,
      timeout: 30000,
    },
    new AbortController().signal,
  );
  input.write('the sealed runtime base');
  const error = await pending.catch((reason: unknown) => reason);
  expect(error instanceof Error ? error.message : '').toBe(
    'Could not stream the sealed runtime base to its builder: EPIPE write EPIPE.',
  );
  expect(error instanceof Error ? errorCode(error.cause) : undefined).toBe('EPIPE');
});

test('a base stream cut short fails with its own code and both byte counts', async () => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  replyToBuilderExec((_args, callback) => {
    callback(
      Object.assign(new Error('Command failed'), { code: 124 }),
      '',
      'expected 52428800 bytes, received 32768',
    );
    return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
  });
  const error = await runBuilderCommand(
    config,
    {
      pod,
      command: builderBaseCommand(52428800),
      input: 'ignored',
      timeout: 30000,
      truncated: { exit: 124, code: 'PREPARATION_BASE_TRUNCATED', subject: 'sealed runtime base' },
    },
    new AbortController().signal,
  ).catch((reason: unknown) => reason);
  expect(error).toMatchObject({ name: 'ChildPodError', code: 'PREPARATION_BASE_TRUNCATED' });
  expect(error instanceof Error ? error.message : '').toBe(
    'The preparation builder received a truncated sealed runtime base: expected 52428800 bytes, received 32768.',
  );
});
