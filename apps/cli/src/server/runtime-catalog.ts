import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { runtimeImagesSchema } from '@malm/eval-contracts';
import { required, serverError } from './failures.ts';
import {
  caMount,
  clientCertificateMount,
  clientKeyMount,
  digestPattern,
  pushFailure,
  type Run,
} from './local-registry-images.ts';
import { localRegistryAddress, registryPkiPaths } from './pki.ts';

/** Build the local agent runtime bundle and push its images to the local registry. */
export const buildRuntimeCatalog = async (
  run: Run,
  options: { source: string; directory: string; network: string },
) => {
  const { source, network } = options;
  const bundle = join(options.directory, 'runtime-bundle');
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
