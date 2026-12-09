import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { redactToolOutput, required, serverError } from '../failures.ts';
import {
  apiBuildImage,
  apiContentTag,
  apiImageRepository,
  localImageRepositories,
} from '../images.ts';
import type { runProcess } from '../process.ts';
import { crictlImagesSchema } from '../server.schema.ts';
import { nodeHosts, serverCluster } from './names.ts';
import { k3d } from './tools.ts';

const importAttempts = 3;

/** Node names whose containerd lacks the image; containerd stores it as `docker.io/<ref>`. */
const nodesMissingImage = async (run: typeof runProcess, image: string) => {
  const missing: string[] = [];
  for (const node of nodeHosts) {
    const listed = await run(['docker', 'exec', node, 'crictl', 'images', '-o', 'json']);
    let present = false;
    try {
      const { images } = crictlImagesSchema.parse(parseJson(listed.stdout));
      present = (images ?? []).some(({ repoTags }) =>
        (repoTags ?? []).some((tag) => tag === image || tag === `docker.io/${image}`),
      );
    } catch {
      // An unreadable listing counts as missing.
    }
    if (listed.code !== 0 || !present) {
      missing.push(node);
    }
  }
  return missing;
};

const imageIncomplete = (missing: string[], attempts: number, hint: string) =>
  serverError(
    'IMAGE_IMPORT_INCOMPLETE',
    `The API image is missing on ${missing.join(', ')} after ${String(attempts)} ${attempts === 1 ? 'pull' : 'imports'}.`,
    hint,
    { nodes: missing.join(',') },
  );

/**
 * A released image is pulled by digest on every node. `docker save` of a pulled image can write a
 * tar without layers on Docker's containerd image store, so there is nothing to import.
 */
const pullApiImageOnNodes = async (
  run: typeof runProcess,
  options: { image: string; reference: string },
) => {
  const { image, reference } = options;
  for (const node of nodeHosts) {
    const ctr = ['docker', 'exec', node, 'ctr', '-n', 'k8s.io', 'images'];
    required(
      await run([...ctr, 'pull', reference]),
      'IMAGE_IMPORT_FAILED',
      `The API image could not be pulled on ${node}.`,
      'Check that the cluster can reach ghcr.io, then run malm server up again.',
      { node },
    );
    required(
      await run([...ctr, 'tag', '--force', reference, `docker.io/${image}`]),
      'IMAGE_IMPORT_FAILED',
      `The API image could not be tagged on ${node}.`,
      'Run malm server down, then malm server up again.',
      { node },
    );
  }
  const missing = await nodesMissingImage(run, image);
  if (missing.length > 0) {
    throw imageIncomplete(
      missing,
      1,
      'Check that the cluster can reach ghcr.io, then run malm server up again.',
    );
  }
};

/**
 * `k3d image import` can exit 0 without loading the image (seen with Docker's containerd
 * snapshotter), which later stalls the install in ImagePullBackOff. Verify every node and retry.
 * A released image (`pulled` is its digest reference) is pulled on each node instead.
 */
export const importApiImage = async (
  run: typeof runProcess,
  options: {
    image: string;
    socket: string;
    pulled?: string | undefined;
    delayMs?: number | undefined;
  },
) => {
  const { image, socket, pulled, delayMs = 2000 } = options;
  if (pulled !== undefined) {
    await pullApiImageOnNodes(run, { image, reference: pulled });
    return;
  }
  let missing: string[] = [];
  for (let attempt = 1; attempt <= importAttempts; attempt += 1) {
    required(
      await k3d(run, { args: ['image', 'import', image, '--cluster', serverCluster], socket }),
      'IMAGE_IMPORT_FAILED',
      'The API image could not be imported into the cluster.',
      'Check that the image built and Docker is running, then run malm server up again.',
    );
    missing = await nodesMissingImage(run, image);
    if (missing.length === 0) {
      return;
    }
    if (attempt < importAttempts) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw imageIncomplete(
    missing,
    importAttempts,
    "Running malm server up again cannot fix this. Switch Docker to its classic image store (Docker Desktop: turn off 'Use containerd for pulling and storing images'), then run malm server up again.",
  );
};

export const buildApiImage = async (run: typeof runProcess, source: string): Promise<void> => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-api-'));
  const output = join(directory, 'artifacts');
  try {
    required(
      await run(
        ['bash', join(source, 'apps/api/scripts/build-local-artifacts.sh'), 'api', output],
        {
          cwd: source,
        },
      ),
      'IMAGE_BUILD_FAILED',
      'Building the API artifact failed.',
      'Check Docker and its Buildx plugin, then run malm server up again to rebuild.',
      { stage: 'build' },
    );
    required(
      await run([
        'docker',
        'build',
        '--file',
        join(source, 'apps/api/Dockerfile'),
        '--tag',
        apiBuildImage,
        join(output, 'api-artifact'),
      ]),
      'IMAGE_BUILD_FAILED',
      'Building the API image failed.',
      'See the reported stderr lines, then repeat malm server up to rebuild.',
      { stage: 'docker_build' },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

/**
 * Tag the build by content, so a re-run that produced a different image passes a
 * different Helm value and the deployment rolls out the rebuilt image.
 */
export const imageContentTag = async (
  run: typeof runProcess,
  image: string = apiBuildImage,
): Promise<string> => {
  const inspected = required(
    await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', image]),
    'IMAGE_BUILD_FAILED',
    'The API image was built without an inspectable ID.',
    'Repeat malm server up to rebuild the image.',
    { stage: 'inspect' },
  );
  const imageId = inspected.stdout.trim();
  if (!/^sha256:[a-f0-9]{64}$/u.test(imageId)) {
    throw serverError(
      'IMAGE_BUILD_FAILED',
      'The API image ID was not a content digest.',
      'Repeat malm server up to rebuild the image.',
      { stage: 'inspect' },
    );
  }
  const tag = apiContentTag(imageId);
  required(
    await run(['docker', 'tag', image, `${apiImageRepository}:${tag}`]),
    'IMAGE_BUILD_FAILED',
    'The API image could not be tagged with its content.',
    'Repeat malm server up to rebuild the image.',
    { stage: 'tag' },
  );
  return tag;
};

/** Pull the release API image by digest, which Docker verifies, and tag it by content like a build. */
export const pullApiImage = async (
  run: typeof runProcess,
  reference: string,
  signal?: AbortSignal,
): Promise<string> => {
  required(
    await run(['docker', 'pull', '--quiet', reference], signal ? { signal } : {}),
    'SERVER_IMAGE_PULL_FAILED',
    'The API image could not be pulled from ghcr.io.',
    'Check the network connection to ghcr.io and Docker, then run malm server up again.',
    { image: 'malm-api', stage: 'pull' },
  );
  return imageContentTag(run, reference);
};

/**
 * The tags `server up` creates: the build tag and the content tags. A
 * contributor's own `development` builds in the same repositories stay.
 */
const localImageTagPattern = /^[^:]+(?:\/[^:]+)*:(?:local-server|sha-[a-f0-9]{12})$/u;

const listLocalImages = async (run: typeof runProcess): Promise<string[]> => {
  const listed = required(
    await run([
      'docker',
      'image',
      'ls',
      '--format',
      '{{.Repository}}:{{.Tag}}',
      ...localImageRepositories.flatMap((repository) => ['--filter', `reference=${repository}`]),
    ]),
    'IMAGE_DELETE_FAILED',
    'The local server Docker images could not be listed for removal.',
    'Check Docker, then run malm server down --remove-images again.',
  );
  return listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => localImageTagPattern.test(line));
};

/** Docker's sizes by image ID for the references, which are the bytes a removal can free. */
const imageSizes = async (run: typeof runProcess, references: string[]) => {
  const sizes = new Map<string, number>();
  const inspected = await run([
    'docker',
    'image',
    'inspect',
    '--format',
    '{{.Id}} {{.Size}}',
    ...references,
  ]);
  for (const line of inspected.stdout.split('\n')) {
    const [id, size] = line.trim().split(' ');
    if (id && size && /^\d+$/u.test(size)) {
      sizes.set(id, Number(size));
    }
  }
  return sizes;
};

/** An image that keeps another tag is untagged, not freed. */
const freedBytes = async (run: typeof runProcess, sizes: Map<string, number>) => {
  const kept = new Set(
    (await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', ...sizes.keys()])).stdout
      .split('\n')
      .map((line) => line.trim()),
  );
  let bytes = 0;
  for (const [id, size] of sizes) {
    if (!kept.has(id)) {
      bytes += size;
    }
  }
  return bytes;
};

/**
 * Delete the images `server up` built, by tag. An image Docker still needs
 * stays and is reported; the totals count only what is gone.
 */
export const removeLocalImages = async (
  run: typeof runProcess,
  warnings: string[],
): Promise<{ removed: number; bytes: number }> => {
  const references = await listLocalImages(run);
  if (references.length === 0) {
    return { removed: 0, bytes: 0 };
  }
  const sizes = await imageSizes(run, references);
  const result = await run(['docker', 'image', 'rm', ...references]);
  const left = await listLocalImages(run);
  if (result.code !== 0) {
    const detail = redactToolOutput(result.stderr);
    warnings.push(
      `Some Malm images could not be removed${detail ? `: ${detail}` : ''}. Remove them with docker image rm once nothing uses them.`,
    );
  }
  return { removed: references.length - left.length, bytes: await freedBytes(run, sizes) };
};
