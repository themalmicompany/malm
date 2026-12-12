import { createHash } from 'node:crypto';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { executableName, sha256Schema } from '@malm/eval-contracts';
import { candidateRecipe } from '../docker/build/builder-candidate.ts';
import type { Recipe } from '../docker/build/recipe.ts';

/**
 * A registry reference pinned by digest. The provider pulls this image without
 * Malm's registry credentials, so it is a published runtime image, never a
 * local tag or a mutable name.
 */
const publishedReference = /^[^\s@]+@sha256:[a-f0-9]{64}$/u;
/** The named build context the Git and marketplace recipes fetch. */
const gitContext = 'malm-git';

/**
 * One build-context entry, named as its `COPY` source reads it: a file by its
 * path, a folder by the trailing-slash path with the snapshot digest its stager
 * verified.
 */
type StagedFile = { path: string; sha256: string };

/** One candidate Dockerfile a sandbox provider builds; every field is fixed input. */
type ProviderDockerfileInput = {
  /** The published runtime image for the requested agents, pinned by digest. */
  baseReference: string;
  /** What the isolated builder installs today for this source and interface. */
  recipe: Recipe;
  /** Commands the CLI recorder wraps; empty when the candidate records none. */
  recorded: readonly string[];
  /** A stdio MCP server keeps its executable and buffers output through pipes. */
  stdio: boolean;
  /** Everything the caller stages beside the Dockerfile, so the hash covers the bytes it builds. */
  contextFiles: readonly StagedFile[];
};

const baseStage = (reference: string) => {
  if (!publishedReference.test(reference)) {
    throw new Error('A provider build starts from a published runtime image pinned by digest.');
  }
  return `FROM ${reference} AS malm-base`;
};

/** The context source a `COPY` reads, or nothing for a stage copy and other instructions. */
const copySource = (line: string) => {
  if (!line.startsWith('COPY ')) {
    return undefined;
  }
  const tokens = line.slice('COPY '.length).trim().split(/\s+/u);
  if (tokens.some((token) => token.startsWith('--from='))) {
    return undefined;
  }
  return tokens.find((token) => !token.startsWith('--'));
};

/** Every path the Dockerfile copies from the build context rather than from an image stage. */
const contextSources = (dockerfile: string) =>
  dockerfile
    .split('\n')
    .map(copySource)
    .filter((source): source is string => source !== undefined);

const byPath = (left: StagedFile, right: StagedFile) =>
  left.path < right.path ? -1 : left.path > right.path ? 1 : 0;

/** Refuse a context that misses a copy source or stages a path nothing reads. */
const verifiedContext = (dockerfile: string, files: readonly StagedFile[]) => {
  const sources = contextSources(dockerfile);
  for (const file of files) {
    sha256Schema.parse(file.sha256);
  }
  const missing = sources.find((source) => !files.some((file) => file.path === source));
  if (missing) {
    throw new Error(`The provider build context is missing ${missing}.`);
  }
  const unused = files.find((file) => !sources.includes(file.path));
  if (unused) {
    throw new Error(
      `The provider build context stages ${unused.path}, which the Dockerfile never reads.`,
    );
  }
  return [...files].sort(byPath);
};

const contextManifest = (files: readonly StagedFile[], recipe: Recipe) => ({
  files,
  ...(recipe.git
    ? { git: { name: gitContext, url: recipe.git.url, revision: recipe.git.revision } }
    : {}),
});

/**
 * The Dockerfile a sandbox provider builds and caches for one candidate, with
 * the hash and size its prepared-image record keeps in place of a digest. It is
 * the published runtime image, which already carries the agents, then the same
 * source recipe, CLI recorder and identity facts the isolated builder installs.
 * The runtime image is named as the base stage instead of being mounted from a
 * builder-local OCI layout; everything else the build reads is the context the
 * caller stages, which the record also hashes.
 */
export const providerDockerfile = (input: ProviderDockerfileInput) => {
  for (const command of input.recorded) {
    executableName.parse(command);
  }
  const dockerfile = [
    baseStage(input.baseReference),
    candidateRecipe(input.recipe, input.recorded, input.stdio),
  ].join('\n');
  const body = Buffer.from(dockerfile, 'utf8');
  const context = contextManifest(verifiedContext(dockerfile, input.contextFiles), input.recipe);
  return {
    dockerfile,
    sha256: createHash('sha256').update(body).digest('hex'),
    bytes: body.byteLength,
    context,
    context_sha256: canonicalJson(toJsonValue(context)).hash,
  };
};
