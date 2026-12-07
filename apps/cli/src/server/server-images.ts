import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errorCode } from '@malm/os-compat';
import { serverError } from './failures.ts';
import { serverImagesSchema, type ServerImages } from './server-images.schema.ts';
import type { runProcess } from './process.ts';

declare const MALM_CLI_VERSION: string;

export type PlatformImages = ServerImages['platforms']['linux/amd64'];

/** The release manifest the CLI package bundles; a source checkout has none. */
export const readServerImages = async (packageRoot: string): Promise<ServerImages | undefined> => {
  let contents: string;
  try {
    contents = await readFile(join(packageRoot, 'server-images.json'), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  let manifest: ServerImages;
  try {
    manifest = serverImagesSchema.parse(JSON.parse(contents));
  } catch {
    throw serverError(
      'SERVER_IMAGES_INVALID',
      'The release image manifest bundled with this CLI is unreadable.',
      'Reinstall the CLI (npm install -g @malmhq/malm).',
    );
  }
  // Images from another release must never pair with this CLI's chart.
  if (manifest.version !== MALM_CLI_VERSION) {
    throw serverError(
      'SERVER_IMAGES_INVALID',
      `The bundled image manifest is for ${manifest.version} but this CLI is ${MALM_CLI_VERSION}.`,
      'Reinstall the CLI (npm install -g @malmhq/malm).',
    );
  }
  return manifest;
};

/** A release carries its chart and AppArmor files, so it needs a checkout only when --source asks for one. */
export const releaseSource = async (
  explicit: string | undefined,
  packageRoot: string | undefined,
): Promise<string | undefined> =>
  explicit === undefined && packageRoot !== undefined && (await readServerImages(packageRoot))
    ? packageRoot
    : undefined;

/** The image set for the Docker engine's own platform, which may differ from the host's. */
export const enginePlatformImages = async (
  run: typeof runProcess,
  manifest: ServerImages,
): Promise<PlatformImages> => {
  const result = await run(['docker', 'info', '--format', '{{.OSType}}/{{.Architecture}}']);
  const engine = result.stdout.trim();
  const platform =
    engine === 'linux/x86_64'
      ? 'linux/amd64'
      : engine === 'linux/aarch64' || engine === 'linux/arm64'
        ? 'linux/arm64'
        : undefined;
  if (result.code !== 0 || platform === undefined) {
    throw serverError(
      'SERVER_IMAGE_PULL_FAILED',
      `The Docker engine platform ${engine || 'is unknown'} has no release images.`,
      'Release images exist for linux/amd64 and linux/arm64. Run the CLI from a source checkout to build for another platform.',
      { stage: 'platform' },
    );
  }
  return manifest.platforms[platform];
};
