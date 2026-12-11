import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import {
  inputManifestSchema,
  inputReferenceSchema,
  preparationLocalSourceBytesLimit,
  preparationPluginFolderSchema,
} from '@malm/eval-contracts';
import type { EvalConfig } from '@malm/eval-contracts';
import type { z } from 'zod';
import { controllerFactSchema } from '../config.schema.ts';
import { ChildPodError } from '../runtime/child-pod.ts';
import { optionalControllerFact } from '../state.ts';
import { controllerExecutionRoot } from './inputs.ts';

const localSourceFailure = (message: string) =>
  new ChildPodError('PREPARATION_LOCAL_SOURCE_INVALID', message);

type StagedLocalSource = {
  inputsDirectory: string;
  path: string;
  manifest: {
    files: readonly {
      path: string;
      bytes: number;
      sha256: string;
      executable?: true | undefined;
    }[];
  };
};
type ManifestEntry = StagedLocalSource['manifest']['files'][number];

/** The manifest entry for the uploaded executable, when it is present, non-empty and within the cap. */
const stagedLocalEntry = (input: StagedLocalSource) => {
  const entry = input.manifest.files.find((file) => file.path === input.path);
  if (!entry) {
    throw localSourceFailure(
      `The local executable "${input.path}" is not among the uploaded inputs. Run malm eval setup again so source.path is uploaded.`,
    );
  }
  if (entry.bytes > preparationLocalSourceBytesLimit) {
    throw new ChildPodError(
      'PREPARATION_LOCAL_SOURCE_TOO_LARGE',
      `The local executable "${input.path}" exceeds the ${String(
        preparationLocalSourceBytesLimit / 1024 ** 2,
      )} MiB limit. Build or extract a smaller single Linux executable and retry setup.`,
    );
  }
  if (entry.bytes === 0) {
    throw localSourceFailure(
      `The local executable "${input.path}" is empty. Point source.path at the built Linux binary.`,
    );
  }
  return entry;
};

/** Require the opened descriptor to be the regular file the manifest names, inside the inputs. */
const requireSealedLocation = async (opened: {
  path: string;
  entry: ManifestEntry;
  info: Stats;
  target: string;
  realInputs: string;
}) => {
  const { path, entry, info, target, realInputs } = opened;
  if (!info.isFile()) {
    throw localSourceFailure(
      `The uploaded local executable "${path}" is not a regular file. Re-run malm eval setup to upload the built binary.`,
    );
  }
  if (info.size !== entry.bytes) {
    throw localSourceFailure(
      `The uploaded local executable "${path}" differs in size from its sealed input entry. Re-run malm eval setup to upload the current bytes.`,
    );
  }
  const resolved = await realpath(target);
  if (resolved !== join(realInputs, path)) {
    throw localSourceFailure(
      `The uploaded local executable "${path}" resolves outside the execution inputs. Re-run malm eval setup from the intended directory.`,
    );
  }
  // `realpath` only compares names: a parent symlink could have been swapped
  // between `open` and `realpath`. Require the resolved path to be the same
  // inode the descriptor already opened before reading its bytes.
  const located = await lstat(resolved).catch(() => null);
  if (!located || !located.isFile() || located.dev !== info.dev || located.ino !== info.ino) {
    throw localSourceFailure(
      `The uploaded local executable "${path}" changed after it was opened. Re-run malm eval setup to upload the current bytes.`,
    );
  }
};

/**
 * Read one uploaded executable from the controller-staged inputs and bind it to
 * the frozen input manifest: a non-symlink regular file inside the inputs
 * directory, within the local source cap, whose bytes hash to the manifest entry.
 * The verified bytes are returned once so the caller streams exactly what it
 * checked.
 */
export const readStagedLocalSource = async (
  input: StagedLocalSource,
): Promise<{ sha256: string; bytes: number; body: Buffer }> => {
  const entry = stagedLocalEntry(input);
  const realInputs = await realpath(input.inputsDirectory);
  const target = join(input.inputsDirectory, input.path);
  const file = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => {
    throw localSourceFailure(
      `The uploaded local executable "${input.path}" cannot be opened as a sealed regular file. Re-run malm eval setup to upload it again.`,
    );
  });
  try {
    const info = await file.stat();
    await requireSealedLocation({ path: input.path, entry, info, target, realInputs });
    const body = await file.readFile();
    const after = await file.stat();
    if (
      info.ino !== after.ino ||
      info.mtimeMs !== after.mtimeMs ||
      info.ctimeMs !== after.ctimeMs ||
      createHash('sha256').update(body).digest('hex') !== entry.sha256
    ) {
      throw localSourceFailure(
        `The uploaded local executable "${input.path}" no longer matches its sealed input checksum. Re-run malm eval setup to upload the current bytes.`,
      );
    }
    return { sha256: entry.sha256, bytes: entry.bytes, body };
  } finally {
    await file.close();
  }
};

type InputManifest = z.infer<typeof inputManifestSchema>;
type InputReference = z.infer<typeof inputReferenceSchema>;
type SealedManifestBinding = {
  manifest: InputManifest;
  manifestSource: Record<string, unknown> | null;
  reference: InputReference;
  path: string;
  scope: { org_id: string; evaluation_id: string };
};

const sameJson = (left: InputManifest | InputReference, right: InputManifest | InputReference) =>
  canonicalJson(toJsonValue(left)).hash === canonicalJson(toJsonValue(right)).hash;

const parseSealedManifest = (json: string | undefined) => {
  try {
    if (json !== undefined) {
      return inputManifestSchema.parse(parseJson(json));
    }
  } catch {
    return undefined;
  }
  return undefined;
};

/** Whether the stored reference and the exact stored JSON bytes are the ones the execution sealed. */
const sealedReferenceMatches = (
  stored: ReturnType<typeof inputReferenceSchema.safeParse>,
  json: string | undefined,
  reference: InputReference,
) =>
  stored.success &&
  json !== undefined &&
  sameJson(stored.data, reference) &&
  Buffer.byteLength(json) === reference.bytes &&
  createHash('sha256').update(json).digest('hex') === reference.sha256;

/** Whether the parsed sealed manifest is the given one and belongs to this execution's scope. */
const sealedManifestMatches = (sealed: InputManifest | undefined, input: SealedManifestBinding) =>
  sealed !== undefined &&
  sameJson(sealed, input.manifest) &&
  input.manifest.org_id === input.scope.org_id &&
  input.manifest.evaluation_id === input.scope.evaluation_id &&
  input.manifest.revision === input.reference.revision;

/**
 * Bind the `.manifest.json` fact to the execution's sealed input reference. The
 * input directory can be swapped on disk, so the reference, the exact stored
 * JSON bytes (whose key order is not canonical) and the parsed manifest must
 * all agree before the local executable is installed.
 */
export const bindSealedInputManifest = (input: SealedManifestBinding): void => {
  const stored = inputReferenceSchema.safeParse(input.manifestSource?.['reference']);
  const storedJson = input.manifestSource?.['json'];
  const json = typeof storedJson === 'string' ? storedJson : undefined;
  const sealed = parseSealedManifest(json);
  if (
    !sealedReferenceMatches(stored, json, input.reference) ||
    !sealedManifestMatches(sealed, input)
  ) {
    throw localSourceFailure(
      `The uploaded local executable "${input.path}" has a sealed manifest that does not match this execution. Run malm eval setup again so source.path is uploaded.`,
    );
  }
};

/**
 * Read the uploaded local executable only after binding the staged input
 * manifest to the execution's sealed reference and scope.
 */
/**
 * Read an uploaded plugin folder: every sealed input under `path/`, each verified like
 * a local executable, bundled for the builder with paths relative to the folder.
 */
export const readStagedPluginFolder = async (
  input: StagedLocalSource,
): Promise<{ sha256: string; bytes: number; body: Buffer }> => {
  const prefix = `${input.path}/`;
  const files = [];
  for (const entry of input.manifest.files.filter((file) => file.path.startsWith(prefix))) {
    const content =
      entry.bytes === 0
        ? Buffer.alloc(0)
        : (await readStagedLocalSource({ ...input, path: entry.path })).body;
    files.push({
      path: entry.path.slice(prefix.length),
      content: content.toString('base64'),
      ...(entry.executable ? { executable: true } : {}),
    });
  }
  if (!files.length) {
    throw localSourceFailure(
      `The plugin folder "${input.path}" has no uploaded files. Run malm eval setup again so source.path is uploaded.`,
    );
  }
  const body = Buffer.from(JSON.stringify(preparationPluginFolderSchema.parse({ files })));
  if (body.length > preparationLocalSourceBytesLimit) {
    throw new ChildPodError(
      'PREPARATION_LOCAL_SOURCE_TOO_LARGE',
      `The plugin folder "${input.path}" exceeds the ${String(
        preparationLocalSourceBytesLimit / 1024 ** 2,
      )} MiB limit. Remove build output or dependencies from the folder and retry setup.`,
    );
  }
  return { sha256: createHash('sha256').update(body).digest('hex'), bytes: body.length, body };
};

export const readLocalSource = async (
  input: {
    scope: Parameters<typeof controllerExecutionRoot>[0];
    inputManifest: InputReference;
    evalConfig: EvalConfig;
  },
  source: Extract<NonNullable<EvalConfig['source']>, { kind: 'local' }>,
) => {
  const inputsDirectory = join(controllerExecutionRoot(input.scope), 'inputs');
  const manifest = await optionalControllerFact(
    join(inputsDirectory, '.manifest.json'),
    inputManifestSchema,
  );
  if (!manifest) {
    throw localSourceFailure(
      `The uploaded local executable "${source.path}" has no sealed input manifest. Run malm eval setup again.`,
    );
  }
  bindSealedInputManifest({
    manifest,
    manifestSource: await optionalControllerFact(
      join(inputsDirectory, '.manifest-source.json'),
      controllerFactSchema,
    ),
    reference: input.inputManifest,
    path: source.path,
    scope: input.scope,
  });
  // A plugin's local source is a folder of uploaded files, not one executable.
  return input.evalConfig.interface.kind === 'plugin'
    ? readStagedPluginFolder({ inputsDirectory, path: source.path, manifest })
    : readStagedLocalSource({ inputsDirectory, path: source.path, manifest });
};
