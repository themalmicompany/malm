import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { lstat, mkdir, open, link, unlink, chown, chmod } from 'node:fs/promises';
import { canonicalJson, objectChunkSchema, parseJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  controllerActionClaimSchema,
  inputManifestSchema,
  inputPlanRequestSchema,
  inputReferenceSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { controllerFactSchema } from '../config.schema.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
export const controllerExecutionRoot = (
  scope: Pick<Scope, 'org_id' | 'evaluation_id' | 'execution_id'>,
) =>
  `/var/lib/malm/work/orgs/${scope.org_id}/evaluations/${scope.evaluation_id}/executions/${scope.execution_id}`;

/** The bootstrap root already exists; every newly created ancestor is private and fsynced. */
export const privatePreparationDirectory = async (directory: string) => {
  const root = '/var/lib/malm/work';
  if (!directory.startsWith(root + '/')) {
    throw new Error('Preparation directory escapes its installed root.');
  }
  let current = root;
  for (const part of ['', ...directory.slice(root.length + 1).split('/')]) {
    if (part) {
      const parent = current;
      current = join(current, part);
      await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') {
          throw error;
        }
      });
      const handle = await open(
        parent,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== 0 || info.mode & 0o077) {
      throw new Error('Preparation directory is not privately installed.');
    }
  }
};

const readInput = async (path: string, expected: { sha256: string; bytes: number }) => {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.uid !== 0 ||
      info.mode & 0o222 ||
      info.size !== expected.bytes ||
      info.size > 8 * 1024 ** 2
    ) {
      throw new Error('Frozen input is not sealed and bounded.');
    }
    const body = await file.readFile();
    const after = await file.stat();
    if (
      info.ino !== after.ino ||
      info.mtimeMs !== after.mtimeMs ||
      info.ctimeMs !== after.ctimeMs ||
      createHash('sha256').update(body).digest('hex') !== expected.sha256
    ) {
      throw new Error('Frozen input bytes changed.');
    }
    return body;
  } finally {
    await file.close();
  }
};

const readFrozenInputs = async (
  store: ObjectStore,
  bucket: string,
  scope: Pick<Scope, 'org_id' | 'evaluation_id' | 'execution_id'>,
  ref: z.infer<typeof inputReferenceSchema>,
  signal: AbortSignal,
) => {
  if (ref.bytes > 262144) {
    throw new Error('Frozen input manifest exceeds its metadata allowance.');
  }
  const body = await store.readVerified({ bucket, ...ref }, signal);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of body) {
      const bytes = Buffer.from(objectChunkSchema.parse(part));
      size += bytes.length;
      if (size > 262144) {
        throw new Error('Input manifest is oversized.');
      }
      chunks.push(bytes);
    }
  } finally {
    body.destroy();
  }
  const json = Buffer.concat(chunks).toString('utf8');
  const manifest = inputManifestSchema.parse(parseJson(json));
  const prefix = `orgs/${scope.org_id}/evaluations/${scope.evaluation_id}/inputs/${manifest.upload_id}`;
  if (
    manifest.org_id !== scope.org_id ||
    manifest.evaluation_id !== scope.evaluation_id ||
    manifest.revision !== ref.revision ||
    ref.key !== `${prefix}/manifest.json` ||
    manifest.files.some(
      (file, index) => file.key !== `${prefix}/files/${String(index)}-${file.sha256}`,
    )
  ) {
    throw new Error('Frozen input ownership differs from the execution.');
  }
  inputPlanRequestSchema.parse({
    expected_revision: manifest.revision,
    files: manifest.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
  });
  return { manifest, json };
};

export const stageControllerInputs = async (
  store: ObjectStore,
  bucket: string,
  scope: Scope,
  ref: z.infer<typeof inputReferenceSchema>,
  signal: AbortSignal,
) => {
  controllerActionClaimSchema.parse(scope);
  const { manifest, json } = await readFrozenInputs(store, bucket, scope, ref, signal);
  const directory = join(controllerExecutionRoot(scope), 'inputs');
  await privatePreparationDirectory(directory);
  for (const file of manifest.files) {
    signal.throwIfAborted();
    const target = join(directory, file.path);
    await privatePreparationDirectory(dirname(target));
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      return null;
    });
    if (existing) {
      await readInput(target, file);
      continue;
    }
    const temporary = join(dirname(target), '.' + randomUUID() + '.pending');
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const source = await store.readVerified({ bucket, ...file }, signal);
      try {
        await handle.writeFile(source, { signal });
      } finally {
        source.destroy();
      }
      await handle.chmod(0o400);
      await handle.sync();
      await link(temporary, target);
      const parent = await open(
        dirname(target),
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    } finally {
      await handle.close();
      await unlink(temporary);
    }
  }
  const marker = join(directory, '.manifest.json');
  await saveControllerFact(marker, manifest);
  // The object-store hash authenticates uploaded bytes, whose JSON key order is not canonical.
  await saveControllerFact(join(directory, '.manifest-source.json'), { reference: ref, json });
  return directory;
};

/** Trial runtimes get verified input copies, never access to the private build directory. */
export const copyControllerInputs = async (
  store: ObjectStore,
  bucket: string,
  scope: Pick<Scope, 'org_id' | 'evaluation_id' | 'execution_id'>,
  ref: z.infer<typeof inputReferenceSchema>,
  runtime: string,
  signal: AbortSignal,
) => {
  const source = join(controllerExecutionRoot(scope), 'inputs');
  const original = await optionalControllerFact(
    join(source, '.manifest-source.json'),
    controllerFactSchema,
  );
  let manifest;
  let restore = false;
  if (original) {
    const reference = inputReferenceSchema.parse(original['reference']);
    const json = original['json'];
    if (
      typeof json !== 'string' ||
      canonicalJson(toJsonValue(reference)).hash !== canonicalJson(toJsonValue(ref)).hash ||
      Buffer.byteLength(json) !== ref.bytes ||
      createHash('sha256').update(json).digest('hex') !== ref.sha256
    ) {
      throw new Error('Frozen input manifest bytes differ from their accepted object.');
    }
    manifest = inputManifestSchema.parse(parseJson(json));
  } else {
    manifest = await optionalControllerFact(join(source, '.manifest.json'), inputManifestSchema);
    if (manifest && canonicalJson(toJsonValue(manifest)).hash !== ref.sha256) {
      throw new Error('Frozen input manifest differs from its original canonical reference.');
    }
    if (!manifest) {
      ({ manifest } = await readFrozenInputs(store, bucket, scope, ref, signal));
      restore = true;
    }
  }
  if (manifest.org_id !== scope.org_id || manifest.evaluation_id !== scope.evaluation_id) {
    throw new Error('Trial input scope differs from preparation.');
  }
  const directory = join(runtime, 'inputs');
  await mkdir(directory, { mode: 0o700 });
  const sealed = new Set([directory]);
  for (const file of manifest.files) {
    const target = join(directory, file.path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    for (
      let parent = dirname(target);
      parent === directory || parent.startsWith(directory + '/');
      parent = dirname(parent)
    ) {
      sealed.add(parent);
    }
    signal.throwIfAborted();
    const output = await open(
      target,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o440,
    );
    try {
      if (restore) {
        const body = await store.readVerified({ bucket, ...file }, signal);
        try {
          await output.writeFile(body, { signal });
        } finally {
          body.destroy();
        }
      } else {
        await output.writeFile(await readInput(join(source, file.path), file), { signal });
      }
      await output.chown(0, 2000);
      await output.sync();
    } finally {
      await output.close();
    }
    for (let parent = dirname(target); parent.startsWith(directory); parent = dirname(parent)) {
      const folder = await open(
        parent,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
    }
  }
  // The controller has no DAC override, so it cannot write into a directory it
  // has already handed to uid 2000. Keep every directory private while the
  // files are written, then seal them deepest first.
  for (const parent of [...sealed].sort((left, right) => right.length - left.length)) {
    await chmod(parent, 0o550);
    await chown(parent, 0, 2000);
  }
  return directory;
};
