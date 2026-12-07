import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { runtimeImagesSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { redactToolOutput, required, serverError } from './failures.ts';
import type { BuildSteps } from './build-progress.ts';
import {
  computeBuildImage,
  computeImageRepository,
  contentImageTag,
  controllerBuildImage,
  controllerImageRepository,
  preparationBuilderBuildImage,
  preparationBuilderRepository,
  pushToolImage,
} from './images.ts';
import { localRegistryAddress, redactPem, registryPkiPaths } from './pki.ts';
import type { runProcess } from './process.ts';
import type { processResultSchema } from './server.schema.ts';
import { serverDirectory } from './state.ts';

/** Where the push tool reads its client identity; no other PKI file is mounted. */
const certificateMount = '/etc/malm-push';
const caMount = `${certificateMount}/ca.crt`;
const clientCertificateMount = `${certificateMount}/client.cert`;
const clientKeyMount = `${certificateMount}/client.key`;
const archiveMount = '/image.tar';
/** The push tool writes the pushed manifest digest to stdout. */
const digestTarget = '/dev/stdout';
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const manifestPattern = /^[a-f0-9]{64}$/u;

/** The digest references and runtime identity the controller install consumes. */
type ControllerImages = {
  controller: string;
  compute: string;
  builder: string;
  runtime_sha256: string;
  runtime_catalog_sha256?: string;
};

type Run = typeof runProcess;
type PushCode =
  | 'CONTROLLER_IMAGE_PUSH_FAILED'
  | 'COMPUTE_IMAGE_PUSH_FAILED'
  | 'PREPARATION_BUILDER_IMAGE_PUSH_FAILED';
type BuildCode =
  | 'CONTROLLER_IMAGE_BUILD_FAILED'
  | 'COMPUTE_IMAGE_BUILD_FAILED'
  | 'PREPARATION_BUILDER_BUILD_FAILED';
/** The shared build script returns only a local content tag, never a digest. */
const preparationBuilderTagPattern = new RegExp(
  `^${preparationBuilderRepository}:sha-[a-f0-9]{12}$`,
  'u',
);

const imageArchivesDirectory = (): string => join(serverDirectory(), 'images');

/** A push failure, with the tool's output stripped of escapes and PEM blocks. */
const pushFailure = (
  result: z.infer<typeof processResultSchema>,
  code: PushCode,
  name: string,
  stage: 'save' | 'push',
): never => {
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

/** The content tag for a freshly built image, so a rebuild pushes a new digest. */
const tagByContent = async (
  run: Run,
  options: { buildImage: string; repository: string; code: BuildCode; name: string },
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

const buildRuntimeCatalog = async (
  run: Run,
  source: string,
  directory: string,
  network: string,
) => {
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
    pushFailure(result, 'CONTROLLER_IMAGE_PUSH_FAILED', 'agent runtime', 'push');
  }
  return { catalogPath, contents, platform: catalog.platform, sha256 };
};

/** Build the controller image with the repository's own script, then tag it by content. */
const buildController = async (
  run: Run,
  source: string,
  directory: string,
  catalog?: Awaited<ReturnType<typeof buildRuntimeCatalog>>,
): Promise<string> => {
  required(
    await run(
      [
        'bash',
        join(source, 'apps/api/scripts/build-controller-image.sh'),
        '--image',
        controllerBuildImage,
        ...(catalog
          ? ['--platform', catalog.platform, '--runtime-images', catalog.catalogPath]
          : ['--no-runtime-images']),
        '--artifact-dir',
        directory,
      ],
      { cwd: source },
    ),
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
  return tagByContent(run, {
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

/** Build the compute image from the artifact the controller build just wrote. */
const buildCompute = async (
  run: Run,
  source: string,
  artifact: string,
  platform?: string,
): Promise<{ tag: string; runtimeSha256: string }> => {
  const runtimeSha256 = await runtimeManifest(artifact);
  required(
    await run([
      'docker',
      'build',
      ...(platform ? ['--platform', platform] : []),
      '--build-arg',
      `MALM_EVAL_RELEASE_SHA256=${runtimeSha256}`,
      '--file',
      join(source, 'infra/kubernetes/trials/runtime/Dockerfile'),
      '--tag',
      computeBuildImage,
      artifact,
    ]),
    'COMPUTE_IMAGE_BUILD_FAILED',
    'Building the compute image failed.',
    'See the reported stderr lines, then run malm server up again to rebuild.',
    { stage: 'build' },
  );
  return {
    tag: await tagByContent(run, {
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
  source: string,
  artifacts: string,
  platform?: string,
): Promise<string> => {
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
 * Push one built image from a `docker save` archive. The registry demands a
 * client certificate for every request, so the push certificate, its key and
 * the CA are mounted read-only and named only by their mount paths. The tool
 * writes the pushed manifest digest to stdout; nothing is read back from the
 * daemon's own image metadata.
 */
const pushImage = async (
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
    pushFailure(saved, options.code, options.name, 'save');
  }
  const paths = registryPkiPaths();
  const pushed = await run([
    'docker',
    'run',
    '--rm',
    '--network',
    options.network,
    '--volume',
    `${options.archive}:${archiveMount}:ro`,
    '--volume',
    `${paths.ca}:${caMount}:ro`,
    '--volume',
    `${paths.pushCertificate}:${clientCertificateMount}:ro`,
    '--volume',
    `${paths.pushKey}:${clientKeyMount}:ro`,
    pushToolImage,
    'copy',
    // Without --quiet, progress lines share stdout with the digest file.
    '--quiet',
    '--dest-cert-dir',
    certificateMount,
    '--dest-tls-verify=true',
    '--digestfile',
    digestTarget,
    `docker-archive:${archiveMount}`,
    `docker://${localRegistryAddress}/${reference}`,
  ]);
  // The pushed archive is no longer needed; drop it before the next one is saved.
  await rm(options.archive, { force: true });
  if (pushed.code !== 0) {
    pushFailure(pushed, options.code, options.name, 'push');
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
  const artifacts = await mkdtemp(join(tmpdir(), 'malm-controller-'));
  try {
    const { step } = options;
    const catalog = options.sealRuntime
      ? await step('runtime tool, agent runtime and 3 reviewer images', 5, () =>
          buildRuntimeCatalog(options.run, options.source, artifacts, options.network),
        )
      : undefined;
    const controllerTag = await step('malm-controller', 1, () =>
      buildController(options.run, options.source, artifacts, catalog),
    );
    const compute = await step('malm-compute', 1, () =>
      buildCompute(
        options.run,
        options.source,
        join(artifacts, '.local/eval-artifact'),
        catalog?.platform,
      ),
    );
    const builderTag = await step('malm-preparation-builder', 1, () =>
      buildPreparationBuilder(options.run, options.source, artifacts, catalog?.platform),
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
