import { join } from 'node:path';
import { trackBuild } from '../build-progress.ts';
import { buildControllerImagesLocally } from '../controller-images.ts';
import { apiImageRepository } from '../images.ts';
import { buildApiImage, imageContentTag } from '../lifecycle/docker-images.ts';
import type { runProcess } from '../process.ts';
import { enginePlatformImages, readServerImages } from '../server-images.ts';
import { requireServerSource } from '../source.ts';

/**
 * The bundled database and object store, pinned by digest. The chart pins the
 * same two images for a cluster install; the compose project is their owner
 * once that chart is removed.
 */
export const postgresImage =
  'mirror.gcr.io/library/postgres:18.7-bookworm@sha256:e742a2668255221388004f3a42b6150a2103f5054ab3a4a93ae9e4f01e551c35';
export const objectStoreImage =
  'chrislusf/seaweedfs:4.56@sha256:01e431db4f26c46be5c9a038e52931e7a067066b4d1fa3cbf08f720481f8466d';

/**
 * Every image the compose project runs. A release pins them by digest; a source
 * build tags them locally. `down --remove-images` deletes the Malm three; the
 * bundled database and object store images stay, like any shared image.
 */
export type ComposeImages = {
  api: string;
  controller: string;
  compute: string;
  postgres: string;
  objectStore: string;
  runtimeSha256: string;
};

type Run = typeof runProcess;

/** The compose files this CLI ships beside its images. */
export type ComposeInstall = { images: ComposeImages; templateDirectory: string };

/** Docker verifies a digest when Compose pulls it, so the release needs no local tag. */
const releasedComposeImages = async (
  run: Run,
  packageRoot: string,
): Promise<ComposeImages | undefined> => {
  const manifest = await readServerImages(packageRoot);
  if (manifest === undefined) {
    return undefined;
  }
  const platform = await enginePlatformImages(run, manifest);
  return {
    api: platform.api,
    controller: platform.controller,
    compute: platform.compute,
    postgres: postgresImage,
    objectStore: objectStoreImage,
    runtimeSha256: platform.runtime_sha256,
  };
};

const builtComposeImages = async (options: {
  run: Run;
  source: string;
  log: (message: string) => void;
}): Promise<ComposeImages> => {
  const { run, source, log } = options;
  const step = trackBuild(3, log);
  await step('malm-api', 1, () => buildApiImage(run, source));
  const api = `${apiImageRepository}:${await imageContentTag(run)}`;
  const controller = await buildControllerImagesLocally({ run, source, step });
  return {
    api,
    controller: controller.controller,
    compute: controller.compute,
    postgres: postgresImage,
    objectStore: objectStoreImage,
    runtimeSha256: controller.runtime_sha256,
  };
};

/**
 * What this install runs: the release's pinned images and compose files, or a
 * build from a source checkout when the CLI carries no release manifest.
 */
export const resolveComposeInstall = async (options: {
  run: Run;
  packageRoot?: string | undefined;
  source?: string | undefined;
  cwd?: string | undefined;
  log: (message: string) => void;
}): Promise<ComposeInstall> => {
  const released =
    options.packageRoot === undefined
      ? undefined
      : await releasedComposeImages(options.run, options.packageRoot);
  if (released !== undefined && options.packageRoot !== undefined) {
    return {
      images: released,
      templateDirectory: join(options.packageRoot, 'infra/compose'),
    };
  }
  const source = await requireServerSource(options.source, options.cwd);
  return {
    images: await builtComposeImages({ run: options.run, source, log: options.log }),
    templateDirectory: join(source, 'infra/compose'),
  };
};
