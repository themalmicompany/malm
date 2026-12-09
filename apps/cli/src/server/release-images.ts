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

const megabytes = (bytes: number): string =>
  `${Math.round(bytes / 1e6).toLocaleString('en-US')} MB`;

/**
 * The pull counterpart of `buildAndPushControllerImages`: copy the release's
 * controller, compute, builder and (when sealing) runtime images into the local
 * registry and return the same record. Runtime images sit at
 * `malm/runtime/<hex>@<digest>`, where the sealed catalog and the controller look them up.
 */
export const pullControllerImages = async (options: {
  run: Run;
  images: PlatformImages;
  network: string;
  sealRuntime?: boolean;
  step: (text: string) => void;
}): Promise<ControllerImages> => {
  const { run, images, network, step } = options;
  const runtime = options.sealRuntime ? images.runtime_images : [];
  const total = runtime.length + 3;
  let done = 0;
  let bytes: number | undefined = 0;
  const copy = async (name: string, source: string, repository: string): Promise<string> => {
    step(
      `Pull: ${name}… (${String(done)}/${String(total)} images${bytes ? `, ${megabytes(bytes)} done` : ''})`,
    );
    const [reference, size] = await Promise.all([
      copyReleaseImage(run, { network, source, repository, name }),
      releaseImageBytes(run, source),
    ]);
    done += 1;
    bytes = size === undefined || bytes === undefined ? undefined : bytes + size;
    return reference;
  };
  for (const image of runtime) {
    await copy(`${image.kind} runtime`, image.reference, `malm/runtime/${image.digest.slice(7)}`);
  }
  return {
    controller: await copy('malm-controller', images.controller, controllerImageRepository),
    compute: await copy('malm-compute', images.compute, computeImageRepository),
    builder: await copy('malm-preparation-builder', images.builder, preparationBuilderRepository),
    runtime_sha256: images.runtime_sha256,
    ...(options.sealRuntime ? { runtime_catalog_sha256: images.runtime_catalog_sha256 } : {}),
  };
};
