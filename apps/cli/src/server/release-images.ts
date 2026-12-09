import { parseJson } from '@malm/contracts';
import { redactToolOutput, serverError } from './failures.ts';
import {
  computeImageRepository,
  contentImageTag,
  controllerImageRepository,
  preparationBuilderRepository,
  pushToolImage,
} from './images.ts';
import { localRegistryAddress, redactPem } from './pki.ts';
import type { runProcess } from './process.ts';
import { manifestSizesSchema } from './server-images.schema.ts';
import type { PlatformImages } from './server-images.ts';
import { skopeoToRegistry } from './skopeo.ts';

/** The digest references and runtime identity the controller install consumes. */
export type ControllerImages = {
  controller: string;
  compute: string;
  builder: string;
  runtime_sha256: string;
  runtime_catalog_sha256?: string;
};

type Run = typeof runProcess;

/**
 * Copy one released image from GHCR into the local registry, keeping its
 * manifest digest. The source is named by digest, so skopeo refuses different
 * bytes; the digest the registry reports is checked again, so a copy that
 * converted the manifest fails closed instead of recording a digest nothing pins.
 */
export const copyReleaseImage = async (
  run: Run,
  options: { network: string; source: string; repository: string; name: string },
): Promise<string> => {
  const expected = options.source.slice(options.source.indexOf('@') + 1);
  const failed = (message: string, stage: string, stderr?: string): never => {
    throw serverError(
      'SERVER_IMAGE_PULL_FAILED',
      message,
      'Check the network connection to ghcr.io and the local registry, then run malm server up again.',
      { image: options.name, stage, ...(stderr ? { stderr } : {}) },
    );
  };
  const copied = await run(
    skopeoToRegistry({
      network: options.network,
      source: `docker://${options.source}`,
      destination: `docker://${localRegistryAddress}/${options.repository}:${contentImageTag(expected)}`,
      volumes: [],
      flags: ['--preserve-digests'],
    }),
  );
  if (copied.code !== 0) {
    return failed(
      `The ${options.name} image could not be copied from ghcr.io to the local registry.`,
      'copy',
      redactToolOutput(redactPem(copied.stderr)),
    );
  }
  if (copied.stdout.trim() !== expected) {
    return failed(
      `The ${options.name} image changed its digest when it was copied to the local registry.`,
      'digest',
    );
  }
  return `${localRegistryAddress}/${options.repository}@${expected}`;
};

/** Compressed bytes the copy transfers, from the source manifest; undefined when it lists no layers (an index) or cannot be read. */
const releaseImageBytes = async (run: Run, source: string): Promise<number | undefined> => {
  const inspected = await run([
    'docker',
    'run',
    '--rm',
    pushToolImage,
    'inspect',
    '--raw',
    `docker://${source}`,
  ]);
  try {
    const { config, layers } = manifestSizesSchema.parse(parseJson(inspected.stdout));
    return layers ? layers.reduce((sum, layer) => sum + layer.size, config?.size ?? 0) : undefined;
  } catch {
    return undefined;
  }
};

/** Unknown as soon as one image's size is unknown, so a partial total is never shown. */
const addBytes = (total: number | undefined, size: number | undefined): number | undefined =>
  total === undefined || size === undefined ? undefined : total + size;

const megabytes = (bytes: number): string =>
  `${Math.round(bytes / 1e6).toLocaleString('en-US')} MB`;

const copyLimit = 3;

/**
 * Run the jobs at most `limit` at a time, starting them in order. After a failure
 * nothing new starts and the running jobs finish; the failure of the earliest job
 * is thrown, so each image's own error code and details reach the caller.
 */
const runLimited = async <T>(
  jobs: ReadonlyArray<() => Promise<T>>,
  limit: number,
): Promise<T[]> => {
  const results: T[] = [];
  const failures = new Map<number, unknown>();
  const queue = jobs.entries();
  const worker = async (): Promise<void> => {
    for (const [index, start] of queue) {
      try {
        results[index] = await start();
      } catch (error) {
        failures.set(index, error);
      }
      if (failures.size > 0) {
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  if (failures.size > 0) {
    throw failures.get(Math.min(...failures.keys()));
  }
  return results;
};

type ImageCopy = { name: string; source: string; repository: string };

/** The reviewer image that goes first, and every other image in copy order. */
const copyPlan = (images: PlatformImages, sealRuntime: boolean) => {
  const runtime = (sealRuntime ? images.runtime_images : []).map((image) => ({
    kind: image.kind,
    copy: {
      name: `${image.kind} runtime`,
      source: image.reference,
      repository: `malm/runtime/${image.digest.slice(7)}`,
    },
  }));
  const lead = runtime.find(({ kind }) => kind === 'reviewer')?.copy;
  const controller = {
    name: 'malm-controller',
    source: images.controller,
    repository: controllerImageRepository,
  };
  const compute = {
    name: 'malm-compute',
    source: images.compute,
    repository: computeImageRepository,
  };
  const builder = {
    name: 'malm-preparation-builder',
    source: images.builder,
    repository: preparationBuilderRepository,
  };
  const rest: ImageCopy[] = [
    ...runtime.map(({ copy }) => copy).filter((copy) => copy !== lead),
    controller,
    compute,
    builder,
  ];
  return { lead, rest, controller, compute, builder };
};

/**
 * The pull counterpart of `buildAndPushControllerImages`: copy the release's
 * controller, compute, builder and (when sealing) runtime images into the local
 * registry and return the same record. Runtime images sit at
 * `malm/runtime/<hex>@<digest>`, where the sealed catalog and the controller look them up.
 * One reviewer image goes first and alone: the reviewers share about 260 MB of
 * base layers, so the others then find them in the registry. The rest copy
 * `copyLimit` at a time.
 */
export const pullControllerImages = async (options: {
  run: Run;
  images: PlatformImages;
  network: string;
  sealRuntime?: boolean;
  step: (text: string) => void;
}): Promise<ControllerImages> => {
  const { run, images, network, step } = options;
  const { lead, rest, controller, compute, builder } = copyPlan(
    images,
    options.sealRuntime === true,
  );
  const running = new Set<string>();
  const total = rest.length + (lead ? 1 : 0);
  let done = 0;
  const references = new Map<string, string>();
  let bytes: number | undefined = 0;
  const report = (): void => {
    const size = bytes ? `, ${megabytes(bytes)} image size` : '';
    step(`Pull: ${[...running].join(', ')}… (${String(done)}/${String(total)} images${size})`);
  };
  const job = (image: ImageCopy) => async (): Promise<string> => {
    running.add(image.name);
    report();
    let copied: [string, number | undefined];
    try {
      copied = await Promise.all([
        copyReleaseImage(run, { network, ...image }),
        releaseImageBytes(run, image.source),
      ]);
    } finally {
      running.delete(image.name);
    }
    const [reference, size] = copied;
    done += 1;
    bytes = addBytes(bytes, size);
    references.set(image.name, reference);
    if (running.size > 0) {
      report();
    }
    return reference;
  };
  if (lead) {
    await runLimited([job(lead)], 1);
  }
  await runLimited(rest.map(job), copyLimit);
  const reference = (image: ImageCopy): string => {
    const copied = references.get(image.name);
    if (copied === undefined) {
      throw new Error(`The ${image.name} copy recorded no reference.`);
    }
    return copied;
  };
  return {
    controller: reference(controller),
    compute: reference(compute),
    builder: reference(builder),
    runtime_sha256: images.runtime_sha256,
    ...(options.sealRuntime ? { runtime_catalog_sha256: images.runtime_catalog_sha256 } : {}),
  };
};
