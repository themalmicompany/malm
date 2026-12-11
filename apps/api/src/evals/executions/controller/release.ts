import { constants, type Stats } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { parseJson, sha256 } from '@malm/contracts';
import { errorCode } from '@malm/os-compat';
import { evaluationReleaseManifestSchema, inputPathSchema } from '@malm/eval-contracts';
import { controllerRequestedFactSchema, type ExecutionControllerConfig } from './config.schema.ts';
import { ControllerOperationError } from './diagnostics.ts';
import { optionalControllerFact } from './state.ts';

/** The configured release, or the installed release retained for this pinned artifact. */
const controllerRuntimeFor = (
  config: ExecutionControllerConfig,
  artifact_sha256: string,
): ExecutionControllerConfig =>
  artifact_sha256 === config.CONTROLLER_RUNTIME_SHA256
    ? config
    : {
        ...config,
        CONTROLLER_RUNTIME_SHA256: artifact_sha256,
        CONTROLLER_RUNTIME_DIRECTORY: join(
          dirname(config.CONTROLLER_RUNTIME_DIRECTORY),
          artifact_sha256,
        ),
      };

/** Retained attempts keep their installed runtime; a backend update never repins task evidence. */
export const retainedControllerRuntime = async (
  config: ExecutionControllerConfig,
  root: string,
) => {
  const requested = await optionalControllerFact(
    join(root, 'runtime-requested.json'),
    controllerRequestedFactSchema,
  );
  if (!requested) {
    return config;
  }
  const runtime = controllerRuntimeFor(config, requested.artifact_sha256);
  if (runtime === config) {
    return config;
  }
  await verifyControllerRuntime(
    runtime.CONTROLLER_RUNTIME_DIRECTORY,
    runtime.CONTROLLER_RUNTIME_SHA256,
  );
  return runtime;
};

/** Select and verify an action's original sealed release, including after a backend upgrade. */
export const pinnedControllerRuntime = async (
  config: ExecutionControllerConfig,
  artifact_sha256: string,
) => {
  const runtime = controllerRuntimeFor(config, artifact_sha256);
  const manifest = await verifyControllerRuntime(
    runtime.CONTROLLER_RUNTIME_DIRECTORY,
    runtime.CONTROLLER_RUNTIME_SHA256,
  );
  return { runtime, manifest };
};

const requireReleaseRoot = async (directory: string) => {
  const root = await lstat(directory).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') {
      throw new ControllerOperationError(
        'CONTROLLER_RELEASE_MISSING',
        'The sealed controller release this work was pinned to is no longer installed.',
        { cause: error },
      );
    }
    throw error;
  });
  if (!root.isDirectory() || root.isSymbolicLink() || root.uid !== 0 || root.mode & 0o022) {
    throw new Error('Controller runtime directory is not privately installed.');
  }
};

const readSealedManifest = async (directory: string, expected: string) => {
  const manifestFile = await open(
    join(directory, 'build-manifest.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let text: string;
  try {
    const info = await manifestFile.stat();
    if (!info.isFile() || info.uid !== 0 || info.mode & 0o222 || info.size > 1024 ** 2) {
      throw new Error('Controller runtime manifest is not sealed.');
    }
    text = await manifestFile.readFile('utf8');
  } finally {
    await manifestFile.close();
  }
  if (sha256(Buffer.from(text)) !== expected) {
    throw new Error('Controller runtime release identity changed.');
  }
  const manifest = evaluationReleaseManifestSchema.parse(parseJson(text));
  if (manifest.node !== process.versions.node) {
    throw new Error('Controller and evaluation Node versions differ.');
  }
  return manifest;
};

type ReleaseFileRef = ReturnType<typeof evaluationReleaseManifestSchema.parse>['files'][string];

const requireSealedParents = async (path: string, checked: Set<string>) => {
  for (let parent = dirname(path); !checked.has(parent); parent = dirname(parent)) {
    const info = await lstat(parent);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== 0 || info.mode & 0o022) {
      throw new Error('Controller runtime parent is writable or redirected.');
    }
    checked.add(parent);
  }
};

const isSealedFile = (info: Stats, bytes: number) =>
  info.isFile() && info.uid === 0 && !(info.mode & 0o222) && info.size === bytes;

const hashOpenFile = async (file: FileHandle) => {
  const hash = createHash('sha256');
  for await (const chunk of file.createReadStream({ autoClose: false })) {
    if (!Buffer.isBuffer(chunk)) {
      throw new Error('Runtime inventory stream is not binary.');
    }
    hash.update(chunk);
  }
  return hash.digest('hex');
};

const requireSealedFile = async (path: string, ref: ReleaseFileRef) => {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!isSealedFile(before, ref.bytes)) {
      throw new Error('Controller runtime file is not sealed.');
    }
    const digest = await hashOpenFile(file);
    const after = await file.stat();
    if (
      digest !== ref.sha256 ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      throw new Error('Controller runtime file changed.');
    }
  } finally {
    await file.close();
  }
};

/** Execute only an installed root-owned, read-only inventory matching the frozen release. */
export const verifyControllerRuntime = async (directory: string, expected: string) => {
  await requireReleaseRoot(directory);
  const manifest = await readSealedManifest(directory, expected);
  const checked = new Set([directory]);
  for (const [name, ref] of Object.entries(manifest.files)) {
    inputPathSchema.parse(name);
    const path = resolve(directory, name);
    if (!path.startsWith(directory + '/') || ref.bytes > 32 * 1024 ** 2) {
      throw new Error('Controller runtime inventory escapes its file allowance.');
    }
    await requireSealedParents(path, checked);
    await requireSealedFile(path, ref);
  }
  for (const name of [
    'dist/kubernetes.js',
    'dist/trial-capture.js',
    'dist/eval-runtime/execution/kubernetes/kubernetes-control.py',
    'dist/eval-runtime/execution/harbor/harbor-kubernetes-environment.py',
  ]) {
    if (!manifest.files[name]) {
      throw new Error('Controller runtime is missing its execution/control entry.');
    }
  }
  return manifest;
};
