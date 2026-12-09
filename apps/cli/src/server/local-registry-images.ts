import { rm } from 'node:fs/promises';
import type { z } from 'zod';
import { redactToolOutput, serverError } from './failures.ts';
import {
  contentImageTag,
  controllerImageRepository,
  computeImageRepository,
  preparationBuilderRepository,
  pushToolImage,
} from './images.ts';
import { localRegistryAddress, redactPem, registryPkiPaths } from './pki.ts';
import type { runProcess } from './process.ts';
import type { processResultSchema } from './server.schema.ts';
import type { PlatformImages } from './server-images.ts';

/** Where the push tool reads its client identity; no other PKI file is mounted. */
const certificateMount = '/etc/malm-push';
export const caMount = `${certificateMount}/ca.crt`;
export const clientCertificateMount = `${certificateMount}/client.cert`;
export const clientKeyMount = `${certificateMount}/client.key`;
const archiveMount = '/image.tar';
/** The push tool writes the pushed manifest digest to stdout. */
const digestTarget = '/dev/stdout';
export const digestPattern = /^sha256:[a-f0-9]{64}$/u;

/** The digest references and runtime identity the controller install consumes. */
export type ControllerImages = {
  controller: string;
  compute: string;
  builder: string;
  runtime_sha256: string;
  runtime_catalog_sha256?: string;
};

export type Run = typeof runProcess;
type PushCode =
  | 'CONTROLLER_IMAGE_PUSH_FAILED'
  | 'COMPUTE_IMAGE_PUSH_FAILED'
  | 'PREPARATION_BUILDER_IMAGE_PUSH_FAILED';

/** A push failure, with the tool's output stripped of escapes and PEM blocks. */
export const pushFailure = (
  result: z.infer<typeof processResultSchema>,
  options: { code: PushCode; name: string; stage: 'save' | 'push' },
): never => {
  // Strip PEM blocks before the line tail: a block cut in half by the tail
  // would no longer match, leaving base64 that looks like no secret.
  const stderr = redactToolOutput(redactPem(result.stderr));
  throw serverError(
    options.code,
    `The local ${options.name} image could not be saved or pushed to the local registry.`,
    'Check Docker and the local registry, then run malm server up again to rebuild and push.',
    { stage: options.stage, ...(stderr ? { stderr } : {}) },
  );
};

/**
 * The pinned skopeo command that copies one image into the local registry. The
 * registry demands a client certificate for every request, so the push
 * certificate, its key and the CA are mounted read-only and named only by their
 * mount paths. The tool writes the pushed manifest digest to stdout.
 */
const skopeoToRegistry = (options: {
  network: string;
  source: string;
  destination: string;
  volumes: readonly string[];
  flags?: readonly string[];
}): string[] => {
  const paths = registryPkiPaths();
  return [
    'docker',
    'run',
    '--rm',
    '--network',
    options.network,
    ...[
      ...options.volumes,
      `${paths.ca}:${caMount}:ro`,
      `${paths.pushCertificate}:${clientCertificateMount}:ro`,
      `${paths.pushKey}:${clientKeyMount}:ro`,
    ].flatMap((volume) => ['--volume', volume]),
    pushToolImage,
    'copy',
    // Without --quiet, progress lines share stdout with the digest file.
    '--quiet',
    ...(options.flags ?? []),
    '--dest-cert-dir',
    certificateMount,
    '--dest-tls-verify=true',
    '--digestfile',
    digestTarget,
    options.source,
    options.destination,
  ];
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

/**
 * Copy one released image from GHCR into the local registry, keeping its
 * manifest digest. The source is named by digest, so skopeo refuses different
 * bytes; the digest the registry reports is checked again, so a copy that
 * converted the manifest fails closed instead of recording a digest nothing pins.
 */
const copyReleaseImage = async (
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
  log: (message: string) => void;
}): Promise<ControllerImages> => {
  const { run, images, network, log } = options;
  const copy = async (name: string, source: string, repository: string): Promise<string> => {
    log(`Pull: ${name}…`);
    return copyReleaseImage(run, { network, source, repository, name });
  };
  if (options.sealRuntime) {
    for (const image of images.runtime_images) {
      await copy(`${image.kind} runtime`, image.reference, `malm/runtime/${image.digest.slice(7)}`);
    }
  }
  return {
    controller: await copy('malm-controller', images.controller, controllerImageRepository),
    compute: await copy('malm-compute', images.compute, computeImageRepository),
    builder: await copy('malm-preparation-builder', images.builder, preparationBuilderRepository),
    runtime_sha256: images.runtime_sha256,
    ...(options.sealRuntime ? { runtime_catalog_sha256: images.runtime_catalog_sha256 } : {}),
  };
};
