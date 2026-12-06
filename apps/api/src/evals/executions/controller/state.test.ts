import type * as Files from 'node:fs/promises';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ZodError } from 'zod';
import { errorCode } from '@malm/os-compat';
import { controllerFactSchema, controllerStateOwnerSchema } from './config.schema.ts';

/**
 * The fact store requires root ownership, which a test user cannot create.
 * Stubbing only the reported uid keeps every other read real; refusal cases
 * report a fixed non-root uid so they hold even if the runner is root.
 */
const ownership = vi.hoisted(() => ({ rootOwned: true }));
/** A write-phase method the next opened handle should fail with, standing in for I/O errors. */
type WriteFault = { method: 'writeFile' | 'sync'; error: Error };
const failure = vi.hoisted((): { current: WriteFault | undefined } => ({ current: undefined }));
/** The cleanup unlink should fail with this error, standing in for I/O errors. */
const cleanupFailure = vi.hoisted((): { current: Error | undefined } => ({ current: undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const files = await importOriginal<typeof Files>();
  return {
    ...files,
    unlink: async (path: Parameters<typeof Files.unlink>[0]) => {
      if (cleanupFailure.current !== undefined) {
        throw cleanupFailure.current;
      }
      return files.unlink(path);
    },
    open: async (
      path: Parameters<typeof Files.open>[0],
      flags: Parameters<typeof Files.open>[1],
      mode: Parameters<typeof Files.open>[2],
    ) => {
      const handle = await files.open(path, flags, mode);
      const inspect = handle.stat.bind(handle);
      const uid = ownership.rootOwned ? 0 : 1000;
      const fault = failure.current;
      return Object.assign(
        handle,
        { stat: async () => Object.assign(await inspect(), { uid }) },
        fault === undefined
          ? {}
          : {
              [fault.method]: () => Promise.reject(fault.error),
            },
      );
    },
  };
});
import { optionalControllerFact, readControllerFact, saveControllerFact } from './state.ts';

const ownerFact = () =>
  controllerStateOwnerSchema.parse({
    protocol: 'malm_controller_state_v1',
    controller_id: '50000000-0000-4000-8000-000000000001',
  });
const strandedPending = async () =>
  (await readdir(root)).filter((name) => name.endsWith('.pending'));

let root: string;
beforeEach(async () => {
  ownership.rootOwned = true;
  failure.current = undefined;
  cleanupFailure.current = undefined;
  root = await mkdtemp(
    join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'malm-controller-state-'),
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test('a saved fact round-trips through its schema and leaves no pending file', async () => {
  const path = join(root, 'controller.json');
  const fact = ownerFact();

  await saveControllerFact(path, fact);

  await expect(readControllerFact(path, controllerStateOwnerSchema)).resolves.toStrictEqual(fact);
  expect((await stat(path)).mode & 0o777).toStrictEqual(0o600);
  await expect(strandedPending()).resolves.toStrictEqual([]);
});

test.each(['writeFile', 'sync'] as const)(
  'a %s failure removes the pending file and rethrows the failure',
  async (method) => {
    const path = join(root, 'controller.json');
    const cause = Object.assign(new Error('Injected I/O failure.'), { code: 'EIO' });
    failure.current = { method, error: cause };

    const thrown = await saveControllerFact(path, ownerFact()).catch((error: unknown) => error);

    expect(thrown).toBe(cause);
    await expect(strandedPending()).resolves.toStrictEqual([]);
    const absent = await stat(path).catch((error: unknown) => error);
    expect(errorCode(absent)).toStrictEqual('ENOENT');
  },
);

test.each(['writeFile', 'sync'] as const)(
  'a %s failure stays the reported error when cleanup also fails',
  async (method) => {
    const path = join(root, 'controller.json');
    const cause = Object.assign(new Error('Injected I/O failure.'), { code: 'EIO' });
    failure.current = { method, error: cause };
    cleanupFailure.current = Object.assign(new Error('Injected cleanup failure.'), {
      code: 'EACCES',
    });

    const thrown = await saveControllerFact(path, ownerFact()).catch((error: unknown) => error);

    expect(thrown).toBe(cause);
  },
);

test('a non-ENOENT unlink failure on an otherwise successful save is surfaced', async () => {
  const path = join(root, 'controller.json');
  const cleanup = Object.assign(new Error('Injected cleanup failure.'), { code: 'EACCES' });
  cleanupFailure.current = cleanup;

  const thrown = await saveControllerFact(path, ownerFact()).catch((error: unknown) => error);

  expect(thrown).toBe(cleanup);
  await expect(readControllerFact(path, controllerStateOwnerSchema)).resolves.toStrictEqual(
    ownerFact(),
  );
});

test('an ENOENT unlink failure on an otherwise successful save is tolerated', async () => {
  const path = join(root, 'controller.json');
  cleanupFailure.current = Object.assign(new Error('Nothing to remove.'), { code: 'ENOENT' });

  await expect(saveControllerFact(path, ownerFact())).resolves.toBeUndefined();
  await expect(readControllerFact(path, controllerStateOwnerSchema)).resolves.toStrictEqual(
    ownerFact(),
  );
});

test('saving the same value twice keeps the original file', async () => {
  const path = join(root, 'controller.json');
  const fact = ownerFact();
  await saveControllerFact(path, fact);
  const before = await stat(path);

  await saveControllerFact(path, fact);

  const after = await stat(path);
  expect([after.ino, after.mtimeMs]).toStrictEqual([before.ino, before.mtimeMs]);
  await expect(strandedPending()).resolves.toStrictEqual([]);
});

test('a conflicting save is refused and leaves the original file', async () => {
  const path = join(root, 'controller.json');
  const fact = ownerFact();
  await saveControllerFact(path, fact);
  const before = await stat(path);

  await expect(
    saveControllerFact(path, { ...fact, controller_id: '50000000-0000-4000-8000-000000000002' }),
  ).rejects.toThrow('Controller fact conflicts with its original durable value.');

  const after = await stat(path);
  expect([after.ino, after.mtimeMs]).toStrictEqual([before.ino, before.mtimeMs]);
  await expect(readControllerFact(path, controllerStateOwnerSchema)).resolves.toStrictEqual(fact);
  await expect(strandedPending()).resolves.toStrictEqual([]);
});

test('a fact owned by another user is refused', async () => {
  const path = join(root, 'controller.json');
  await writeFile(path, JSON.stringify(ownerFact()) + '\n', { mode: 0o600 });
  ownership.rootOwned = false;

  await expect(readControllerFact(path, controllerStateOwnerSchema)).rejects.toThrow(
    'Controller fact is unowned or writable.',
  );
});

test('a root-owned fact that is group or world writable is refused', async () => {
  const path = join(root, 'controller.json');
  await writeFile(path, JSON.stringify(ownerFact()) + '\n', { mode: 0o600 });

  for (const mode of [0o620, 0o602]) {
    await chmod(path, mode);
    await expect(readControllerFact(path, controllerStateOwnerSchema)).rejects.toThrow(
      'Controller fact is unowned or writable.',
    );
  }
});

test('a directory at the fact path is refused', async () => {
  const path = join(root, 'controller.json');
  await mkdir(path);

  await expect(readControllerFact(path, controllerStateOwnerSchema)).rejects.toThrow(
    'Controller fact is unowned or writable.',
  );
});

test('a symlink to a valid fact is refused without following it', async () => {
  const target = join(root, 'target.json');
  const path = join(root, 'controller.json');
  await writeFile(target, JSON.stringify(ownerFact()) + '\n', { mode: 0o600 });
  await symlink(target, path);

  const failure = await readControllerFact(path, controllerStateOwnerSchema).catch(
    (error: unknown) => error,
  );

  expect(errorCode(failure)).toStrictEqual('ELOOP');
});

test('a fact that does not match its schema is refused', async () => {
  const path = join(root, 'controller.json');
  await writeFile(path, JSON.stringify({ protocol: 'malm_controller_state_v1' }) + '\n', {
    mode: 0o600,
  });

  await expect(readControllerFact(path, controllerStateOwnerSchema)).rejects.toBeInstanceOf(
    ZodError,
  );
});

test('malformed JSON is refused as a syntax error', async () => {
  const path = join(root, 'controller.json');
  await writeFile(path, '{"protocol":\n', { mode: 0o600 });

  await expect(readControllerFact(path, controllerFactSchema)).rejects.toBeInstanceOf(SyntaxError);
});

test('an absent fact is optional while other failures rethrow', async () => {
  await expect(
    optionalControllerFact(join(root, 'missing.json'), controllerFactSchema),
  ).resolves.toBeNull();

  const path = join(root, 'controller.json');
  await writeFile(path, JSON.stringify(ownerFact()) + '\n', { mode: 0o600 });
  ownership.rootOwned = false;

  await expect(optionalControllerFact(path, controllerStateOwnerSchema)).rejects.toThrow(
    'Controller fact is unowned or writable.',
  );
});
