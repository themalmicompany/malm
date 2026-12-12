import { spawn } from 'node:child_process';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serverError } from './failures.ts';
import { network } from './lifecycle/names.ts';
import { localRegistryAddress } from './pki.ts';
import type { runProcess } from './process.ts';
import { copyReleaseImage } from './release-images.ts';
import type { PlatformImages } from './server-images.ts';
import { prepareBlobCache, skopeoInspectRegistry } from './skopeo.ts';
import { openLock, readK3dServerState, serverDirectory } from './state.ts';

type Run = typeof runProcess;
type RuntimeImage = PlatformImages['runtime_images'][number];

const lockPollMs = 1000;
/** Longest an eval waits for another process's copy of one image; a stalled download then fails instead of hanging. */
export const lockWaitMs = 10 * 60 * 1000;

type Progress = { log: (message: string) => void; waitMs?: number };

const logPath = (): string => join(serverDirectory(), 'runtime-images.log');
const pidPath = (): string => join(serverDirectory(), 'runtime-images.pid');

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

const waitForLock = async (
  lock: { acquire: () => boolean },
  image: RuntimeImage,
  { log, waitMs = lockWaitMs }: Progress,
): Promise<void> => {
  log(
    `Waiting for the ${imageName(image)} runtime image download… Progress: ${logPath()}. Ctrl+C is safe; rerun to resume.`,
  );
  const deadline = Date.now() + waitMs;
  do {
    if (Date.now() >= deadline) {
      throw serverError(
        'SERVER_IMAGE_PULL_FAILED',
        `The ${imageName(image)} runtime image download in another process did not finish in time.`,
        `Read ${logPath()}, then run the command again.`,
        { image: `${imageName(image)} runtime`, stage: 'wait' },
      );
    }
    await new Promise((resolve) => setTimeout(resolve, lockPollMs));
  } while (!lock.acquire());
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
  { log, waitMs = lockWaitMs }: Progress,
): Promise<void> => {
  const hex = image.digest.slice('sha256:'.length);
  const repository = `malm/runtime/${hex}`;
  const locks = join(serverDirectory(), 'runtime-locks');
  await mkdir(locks, { recursive: true, mode: 0o700 });
  const lock = await openLock(join(locks, `${hex}.lock`));
  try {
    if (!lock.acquire()) {
      await waitForLock(lock, image, { log, waitMs });
    }
    await prepareBlobCache();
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
  progress: Progress,
): Promise<void> => {
  for (const image of images) {
    await ensureImage(run, image, progress);
  }
};

/** The release runtime images the local server records; a source build pushed its own and records none. */
const recordedRuntimeImages = async (): Promise<RuntimeImage[]> =>
  (await readK3dServerState())?.controller_images?.runtime_images ?? [];

/** Before an eval on the local server: wait only for the runtime images it uses. */
export const ensureEvalRuntimeImages = async (
  run: Run,
  kinds: readonly string[],
  log: (message: string) => void,
): Promise<void> => {
  await ensureRuntimeImages(run, evalRuntimeImages(await recordedRuntimeImages(), kinds), { log });
};

/** The background download: single-agent images first, the all-agents image last. */
export const downloadRecordedRuntimeImages = async (
  run: Run,
  log: (message: string) => void,
): Promise<void> => {
  const images = (await recordedRuntimeImages()).toSorted(
    (left, right) => left.installations.length - right.installations.length,
  );
  let failed = 0;
  for (const image of images) {
    try {
      await ensureRuntimeImages(run, [image], { log });
    } catch (error) {
      failed += 1;
      log(`Failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failed > 0) {
    throw serverError(
      'SERVER_IMAGE_PULL_FAILED',
      `${String(failed)} of ${String(images.length)} runtime images could not be downloaded.`,
      'The next malm eval run downloads what it needs again.',
    );
  }
};

/** Stop the detached download `server up` started; a missing, stale or reused PID is ignored. */
export const stopRuntimeImageDownload = async (run: Run): Promise<void> => {
  const pid = Number(await readFile(pidPath(), 'utf8').catch(() => ''));
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  const command = await run(['ps', '-p', String(pid), '-o', 'command=']).catch(() => undefined);
  if (command?.code !== 0 || !command.stdout.includes('runtime-images')) {
    return;
  }
  // Its own process group, so the docker client of a running copy stops too.
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    // Exited between the check and the kill.
  }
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
  const log = await open(logPath(), 'a', 0o600);
  try {
    const child = spawn(
      process.execPath,
      [...process.execArgv, entry, 'server', 'runtime-images'],
      {
        detached: true,
        stdio: ['ignore', log.fd, log.fd],
      },
    );
    child.unref();
    await writeFile(pidPath(), String(child.pid), { mode: 0o600 });
  } finally {
    await log.close();
  }
};
