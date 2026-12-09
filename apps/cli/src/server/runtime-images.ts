import { spawn } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { network } from './lifecycle/names.ts';
import { localRegistryAddress } from './pki.ts';
import type { runProcess } from './process.ts';
import { copyReleaseImage } from './release-images.ts';
import type { PlatformImages } from './server-images.ts';
import { skopeoInspectRegistry } from './skopeo.ts';
import { openLock, readServerState, serverDirectory } from './state.ts';

type Run = typeof runProcess;
type RuntimeImage = PlatformImages['runtime_images'][number];

const lockPollMs = 1000;

/** "claude agent", "claude, codex, opencode agent" or "codex reviewer". */
const imageName = (image: RuntimeImage): string =>
  `${image.installations.map((id) => id.slice(0, id.indexOf('@'))).join(', ')} ${image.kind}`;

const carries = (image: RuntimeImage, kind: string): boolean =>
  image.installations.some((id) => id.startsWith(`${kind}@`));

/**
 * The runtime images an eval with these agent kinds runs: the smallest agent
 * image with every kind's CLI, as the controller selects it, and only the
 * reviewer images of those kinds.
 */
export const evalRuntimeImages = (
  images: readonly RuntimeImage[],
  kinds: readonly string[],
): RuntimeImage[] => {
  const agent = images
    .filter((image) => image.kind === 'agent' && kinds.every((kind) => carries(image, kind)))
    .toSorted((left, right) => left.installations.length - right.installations.length)[0];
  const reviewers = images.filter(
    (image) => image.kind === 'reviewer' && kinds.some((kind) => carries(image, kind)),
  );
  return [...(agent ? [agent] : []), ...reviewers];
};

/**
 * Copy one runtime image unless the local registry already has all of it. One
 * process copies an image at a time; another waits for it, then finds the
 * image present. The registry accepts the manifest only after every blob, so a
 * killed copy leaves no image that counts as present and the next caller copies
 * it again. Copy failures keep `SERVER_IMAGE_PULL_FAILED` and the tool's output.
 */
const ensureImage = async (
  run: Run,
  image: RuntimeImage,
  log: (message: string) => void,
): Promise<void> => {
  const hex = image.digest.slice('sha256:'.length);
  const repository = `malm/runtime/${hex}`;
  const locks = join(serverDirectory(), 'runtime-locks');
  await mkdir(locks, { recursive: true, mode: 0o700 });
  const lock = await openLock(join(locks, `${hex}.lock`));
  try {
    if (!lock.acquire()) {
      log(`Waiting for the ${imageName(image)} runtime image download…`);
      do {
        await new Promise((resolve) => setTimeout(resolve, lockPollMs));
      } while (!lock.acquire());
    }
    const present = await run(
      skopeoInspectRegistry(network, `${localRegistryAddress}/${repository}@${image.digest}`),
    );
    if (present.code === 0) {
      return;
    }
    log(`Downloading the ${imageName(image)} runtime image…`);
    await copyReleaseImage(run, {
      network,
      source: image.reference,
      repository,
      name: `${imageName(image)} runtime`,
    });
  } finally {
    lock.close();
  }
};

/** Ensure each image in order, one after another, so later images mount the layers earlier ones brought. */
export const ensureRuntimeImages = async (
  run: Run,
  images: readonly RuntimeImage[],
  log: (message: string) => void,
): Promise<void> => {
  for (const image of images) {
    await ensureImage(run, image, log);
  }
};

/** The release runtime images the local server records; a source build pushed its own and records none. */
const recordedRuntimeImages = async (): Promise<RuntimeImage[]> =>
  (await readServerState())?.controller_images?.runtime_images ?? [];

/** Before an eval on the local server: wait only for the runtime images it uses. */
export const ensureEvalRuntimeImages = async (
  run: Run,
  kinds: readonly string[],
  log: (message: string) => void,
): Promise<void> => {
  await ensureRuntimeImages(run, evalRuntimeImages(await recordedRuntimeImages(), kinds), log);
};

/** The background download: single-agent images first, the all-agents image last. */
export const downloadRecordedRuntimeImages = async (
  run: Run,
  log: (message: string) => void,
): Promise<void> => {
  const images = await recordedRuntimeImages();
  await ensureRuntimeImages(
    run,
    images.toSorted((left, right) => left.installations.length - right.installations.length),
    log,
  );
};

/**
 * Start `malm server runtime-images` detached, writing to a log in the server
 * directory, so `server up` and `ai-providers add` finish without waiting for
 * the runtime images. A failure there is retried by the next eval.
 */
export const startRuntimeImageDownload = async (): Promise<void> => {
  const entry = process.argv[1];
  if (entry === undefined) {
    return;
  }
  await mkdir(serverDirectory(), { recursive: true, mode: 0o700 });
  const log = await open(join(serverDirectory(), 'runtime-images.log'), 'a', 0o600);
  try {
    spawn(process.execPath, [...process.execArgv, entry, 'server', 'runtime-images'], {
      detached: true,
      stdio: ['ignore', log.fd, log.fd],
    }).unref();
  } finally {
    await log.close();
  }
};
