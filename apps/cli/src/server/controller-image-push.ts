import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { runtimeImagesSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { redactToolOutput, required, serverError } from './failures.ts';
import { localRegistryAddress, redactPem, registryPkiPaths } from './pki.ts';
import type { runProcess } from './process.ts';
import type { processResultSchema } from './server.schema.ts';
import {
  caMount,
  clientCertificateMount,
  clientKeyMount,
  digestPattern,
  prepareBlobCache,
  skopeoToRegistry,
} from './skopeo.ts';

const archiveMount = '/image.tar';

type Run = typeof runProcess;
type PushCode =
  | 'CONTROLLER_IMAGE_PUSH_FAILED'
  | 'COMPUTE_IMAGE_PUSH_FAILED'
  | 'PREPARATION_BUILDER_IMAGE_PUSH_FAILED';

/** A push failure, with the tool's output stripped of escapes and PEM blocks. */
const pushFailure = (
  result: z.infer<typeof processResultSchema>,
  options: { code: PushCode; name: string; stage: 'save' | 'push' },
): never => {
  const { code, name, stage } = options;
  // Strip PEM blocks before the line tail: a block cut in half by the tail
  // would no longer match, leaving base64 that looks like no secret.
  const stderr = redactToolOutput(redactPem(result.stderr));
  throw serverError(
    code,
    `The local ${name} image could not be saved or pushed to the local registry.`,
    'Check Docker and the local registry, then run malm server up again to rebuild and push.',
    { stage, ...(stderr ? { stderr } : {}) },
  );
};

export const buildRuntimeCatalog = async (
  run: Run,
  options: { source: string; directory: string; network: string },
) => {
  const { source, directory, network } = options;
  const bundle = join(directory, 'runtime-bundle');
  required(
    await run(['bash', join(source, 'apps/api/scripts/build-local-runtime.sh'), bundle], {
      cwd: source,
    }),
    'CONTROLLER_IMAGE_BUILD_FAILED',
    'Building the local agent runtime bundle failed.',
    'Check Docker and its Buildx plugin, then run malm server up again.',
    { stage: 'runtime-build' },
  );
  const catalogPath = join(bundle, 'runtime-images.json');
  const contents = await readFile(catalogPath);
  const sha256 = createHash('sha256').update(contents).digest('hex');
  const catalog = runtimeImagesSchema.parse(parseJson(contents.toString('utf8')));
  const tool = (await readFile(join(bundle, 'runtime-tool.iid'), 'utf8')).trim();
  if (!digestPattern.test(tool)) {
    throw serverError(
      'CONTROLLER_IMAGE_BUILD_FAILED',
      'The runtime tool image ID is invalid.',
      'Run malm server up to rebuild the local images.',
      { stage: 'runtime-build' },
    );
  }
  const paths = registryPkiPaths();
  const result = await run([
    'docker',
    'run',
    '--rm',
    '--network',
    network,
    '--platform',
    catalog.platform,
    '--entrypoint',
    'python3',
    '--volume',
    `${bundle}:/runtime-bundle:ro`,
    '--volume',
    `${paths.ca}:${caMount}:ro`,
    '--volume',
    `${paths.pushCertificate}:${clientCertificateMount}:ro`,
    '--volume',
    `${paths.pushKey}:${clientKeyMount}:ro`,
    tool,
    'infra/images/publish-local-runtime-images.py',
    '/runtime-bundle',
    `https://${localRegistryAddress}`,
    sha256,
  ]);
  if (result.code !== 0) {
    pushFailure(result, {
      code: 'CONTROLLER_IMAGE_PUSH_FAILED',
      name: 'agent runtime',
      stage: 'push',
    });
  }
  return { catalogPath, contents, platform: catalog.platform, sha256 };
};

/**
 * Push one built image from a `docker save` archive. The registry demands a
 * client certificate for every request, so the push certificate, its key and
 * the CA are mounted read-only and named only by their mount paths. The tool
 * writes the pushed manifest digest to stdout; nothing is read back from the
 * daemon's own image metadata.
 */
export const pushImage = async (
  run: Run,
  options: {
    archive: string;
    network: string;
    tag: string;
    repository: string;
    name: string;
    code: PushCode;
  },
): Promise<string> => {
  const reference = `${options.repository}:${options.tag}`;
  const saved = await run(['docker', 'save', '--output', options.archive, reference]);
  if (saved.code !== 0) {
    pushFailure(saved, { code: options.code, name: options.name, stage: 'save' });
  }
  await prepareBlobCache();
  const pushed = await run(
    skopeoToRegistry({
      network: options.network,
      source: `docker-archive:${archiveMount}`,
      destination: `docker://${localRegistryAddress}/${reference}`,
      volumes: [`${options.archive}:${archiveMount}:ro`],
    }),
  );
  // The pushed archive is no longer needed; drop it before the next one is saved.
  await rm(options.archive, { force: true });
  if (pushed.code !== 0) {
    pushFailure(pushed, { code: options.code, name: options.name, stage: 'push' });
  }
  const digest = pushed.stdout.trim();
  if (!digestPattern.test(digest)) {
    throw serverError(
      options.code,
      `The local ${options.name} push did not report a manifest digest.`,
      'Check the pinned push tool and the local registry, then run malm server up again.',
      { stage: 'digest' },
    );
  }
  return `${localRegistryAddress}/${options.repository}@${digest}`;
};
