import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { required, serverError } from './failures.ts';
import type { BuildSteps } from './build-progress.ts';
import type { CliErrorCode } from '../errors.ts';
import { buildRuntimeCatalog, pushImage } from './controller-image-push.ts';
import {
  computeBuildImage,
  computeImageRepository,
  contentImageTag,
  controllerBuildImage,
  controllerImageRepository,
  preparationBuilderBuildImage,
  preparationBuilderRepository,
} from './images.ts';
import type { runProcess } from './process.ts';
import type { ControllerImages } from './release-images.ts';
import { digestPattern } from './skopeo.ts';
import { serverDirectory } from './state.ts';

const manifestPattern = /^[a-f0-9]{64}$/u;
/** The script's exit status when its compute image build fails. */
const computeBuildExitCode = 3;

type Run = typeof runProcess;
/** The shared build script returns only a local content tag, never a digest. */
const preparationBuilderTagPattern = new RegExp(
  `^${preparationBuilderRepository}:sha-[a-f0-9]{12}$`,
  'u',
);

const imageArchivesDirectory = (): string => join(serverDirectory(), 'images');

/** The content tag for a freshly built image, so a rebuild pushes a new digest. */
export const tagImageByContent = async (
  run: Run,
  options: { buildImage: string; repository: string; code: CliErrorCode; name: string },
): Promise<string> => {
  const inspected = required(
    await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', options.buildImage]),
    options.code,
    `The local ${options.name} image was built without an inspectable ID.`,
    'Run malm server up again to rebuild the image.',
    { stage: 'inspect' },
  );
  const imageId = inspected.stdout.trim();
  if (!digestPattern.test(imageId)) {
    throw serverError(
      options.code,
      `The local ${options.name} image ID was not a content digest.`,
      'Run malm server up again to rebuild the image.',
      { stage: 'inspect' },
    );
  }
  const tag = contentImageTag(imageId);
  required(
    await run(['docker', 'tag', options.buildImage, `${options.repository}:${tag}`]),
    options.code,
    `The local ${options.name} image could not be tagged with its content.`,
    'Run malm server up again to rebuild the image.',
    { stage: 'tag' },
  );
  return tag;
};

/** Build the controller image with the repository's own script, then tag it by content. */
const buildController = async (
  run: Run,
  options: {
    source: string;
    directory: string;
    catalog?: Awaited<ReturnType<typeof buildRuntimeCatalog>> | undefined;
  },
): Promise<string> => {
  const { source, directory, catalog } = options;
  const built = await run(
    [
      'bash',
      join(source, 'apps/api/scripts/build-controller-image.sh'),
      '--image',
      controllerBuildImage,
      '--compute-image',
      computeBuildImage,
      ...(catalog
        ? ['--platform', catalog.platform, '--runtime-images', catalog.catalogPath]
        : ['--no-runtime-images']),
      '--artifact-dir',
      directory,
    ],
    { cwd: source },
  );
  if (built.code === computeBuildExitCode) {
    required(
      built,
      'COMPUTE_IMAGE_BUILD_FAILED',
      'Building the compute image failed.',
      'See the reported stderr lines, then run malm server up again to rebuild.',
      { stage: 'build' },
    );
  }
  required(
    built,
    'CONTROLLER_IMAGE_BUILD_FAILED',
    'Building the controller image failed.',
    'Check Docker and its Buildx plugin, then run malm server up again to rebuild the image.',
    { stage: 'build' },
  );
  if (catalog) {
    const sealed = await readFile(
      join(
        directory,
        '.local/eval-artifact/dist/eval-runtime/preparation/runtime/runtime-images.json',
      ),
    ).catch(() => undefined);
    if (!sealed?.equals(catalog.contents)) {
      throw serverError(
        'CONTROLLER_IMAGE_BUILD_FAILED',
        'The sealed runtime catalog differs from the published catalog.',
        'Run malm server up to rebuild the local images.',
        { stage: 'runtime-seal' },
      );
    }
  }
  return tagImageByContent(run, {
    buildImage: controllerBuildImage,
    repository: controllerImageRepository,
    code: 'CONTROLLER_IMAGE_BUILD_FAILED',
    name: 'controller',
  });
};

/** Read the runtime identity the controller and the compute image share. */
const runtimeManifest = async (artifact: string): Promise<string> => {
  let contents: string;
  try {
    contents = (await readFile(join(artifact, 'build-manifest.sha256'), 'utf8')).trim();
  } catch {
    throw serverError(
      'COMPUTE_IMAGE_BUILD_FAILED',
      'The evaluation runtime manifest could not be read.',
      'Run malm server up again to rebuild the controller and evaluation artifacts.',
      { stage: 'manifest' },
    );
  }
  if (!manifestPattern.test(contents)) {
    throw serverError(
      'COMPUTE_IMAGE_BUILD_FAILED',
      'The evaluation runtime manifest is not a SHA-256 digest.',
      'Run malm server up again to rebuild the evaluation artifact.',
      { stage: 'manifest' },
    );
  }
  return contents;
};

/** Tag the compute image the controller build script built from the artifact. */
const buildCompute = async (
  run: Run,
  artifact: string,
): Promise<{ tag: string; runtimeSha256: string }> => {
  const runtimeSha256 = await runtimeManifest(artifact);
  return {
    tag: await tagImageByContent(run, {
      buildImage: computeBuildImage,
      repository: computeImageRepository,
      code: 'COMPUTE_IMAGE_BUILD_FAILED',
      name: 'compute',
    }),
    runtimeSha256,
  };
};

/**
 * Build the sealed preparation builder from the artifact the controller build
 * just wrote. The shared script does the content tagging itself, so it returns
 * the local tag; the digest-pinned reference is produced by `pushImage`, which
 * reads the registry manifest digest the push tool reports.
 */
const buildPreparationBuilder = async (
  run: Run,
  options: { source: string; artifacts: string; platform?: string | undefined },
): Promise<string> => {
  const { source, artifacts, platform } = options;
  const built = required(
    await run(
      [
        'bash',
        join(source, 'infra/kubernetes/preparation/build-preparation-builder.sh'),
        '--artifact-dir',
        artifacts,
        ...(platform ? ['--platform', platform] : []),
        '--image',
        preparationBuilderBuildImage,
        '--repository',
        preparationBuilderRepository,
      ],
      { cwd: source },
    ),
    'PREPARATION_BUILDER_BUILD_FAILED',
    'Building the preparation builder image failed.',
    'Check Docker and its Buildx plugin, then run malm server up again to rebuild the image.',
    { stage: 'build' },
  );
  const reference = built.stdout.trim();
  if (!preparationBuilderTagPattern.test(reference)) {
    throw serverError(
      'PREPARATION_BUILDER_BUILD_FAILED',
      'The preparation builder image was built without a content tag.',
      'Run malm server up again to rebuild the image.',
      { stage: 'tag' },
    );
  }
  return reference.slice(preparationBuilderRepository.length + 1);
};

/**
 * Build the controller and compute images for a local Compose install. There is
 * no registry to push to: the tags stay on the host's Docker, and the compose
 * project names them directly.
 */
export const buildControllerImagesLocally = async (options: {
  run: Run;
  source: string;
  step: BuildSteps;
}): Promise<{ controller: string; compute: string; runtime_sha256: string }> => {
  const { run, source, step } = options;
  // The Compose install has not created the server directory yet at this point.
  await mkdir(serverDirectory(), { recursive: true, mode: 0o700 });
  const artifacts = await mkdtemp(join(serverDirectory(), 'build-'));
  try {
    const controllerTag = await step('malm-controller', 1, () =>
      buildController(run, { source, directory: artifacts }),
    );
    const compute = await step('malm-compute', 1, () =>
      buildCompute(run, join(artifacts, '.local/eval-artifact')),
    );
    return {
      controller: `${controllerImageRepository}:${controllerTag}`,
      compute: `${computeImageRepository}:${compute.tag}`,
      runtime_sha256: compute.runtimeSha256,
    };
  } finally {
    await rm(artifacts, { recursive: true, force: true });
  }
};

/**
 * Build and push the controller, compute and preparation builder images into
 * the local registry. The caller records the result only after every push
 * succeeded, so an interrupted run rebuilds instead of reusing a half-pushed set.
 *
 */
export const buildAndPushControllerImages = async (options: {
  run: Run;
  source: string;
  /** The Docker network the registry container is attached to. */
  network: string;
  sealRuntime?: boolean;
  step: BuildSteps;
}): Promise<ControllerImages> => {
  const directory = imageArchivesDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const artifacts = await mkdtemp(join(serverDirectory(), 'build-'));
  try {
    const { step } = options;
    const catalog = options.sealRuntime
      ? await step('runtime tool, 4 agent and 3 reviewer images', 8, () =>
          buildRuntimeCatalog(options.run, {
            source: options.source,
            directory: artifacts,
            network: options.network,
          }),
        )
      : undefined;
    const controllerTag = await step('malm-controller', 1, () =>
      buildController(options.run, { source: options.source, directory: artifacts, catalog }),
    );
    const compute = await step('malm-compute', 1, () =>
      buildCompute(options.run, join(artifacts, '.local/eval-artifact')),
    );
    const builderTag = await step('malm-preparation-builder', 1, () =>
      buildPreparationBuilder(options.run, {
        source: options.source,
        artifacts,
        platform: catalog?.platform,
      }),
    );
    const controller = await pushImage(options.run, {
      archive: join(directory, 'controller.tar'),
      network: options.network,
      tag: controllerTag,
      repository: controllerImageRepository,
      name: 'controller',
      code: 'CONTROLLER_IMAGE_PUSH_FAILED',
    });
    const computeReference = await pushImage(options.run, {
      archive: join(directory, 'compute.tar'),
      network: options.network,
      tag: compute.tag,
      repository: computeImageRepository,
      name: 'compute',
      code: 'COMPUTE_IMAGE_PUSH_FAILED',
    });
    const builder = await pushImage(options.run, {
      archive: join(directory, 'builder.tar'),
      network: options.network,
      tag: builderTag,
      repository: preparationBuilderRepository,
      name: 'preparation builder',
      code: 'PREPARATION_BUILDER_IMAGE_PUSH_FAILED',
    });
    return {
      controller,
      compute: computeReference,
      builder,
      runtime_sha256: compute.runtimeSha256,
      ...(catalog ? { runtime_catalog_sha256: catalog.sha256 } : {}),
    };
  } finally {
    await Promise.all(
      [artifacts, directory].map((path) => rm(path, { recursive: true, force: true })),
    );
  }
};
