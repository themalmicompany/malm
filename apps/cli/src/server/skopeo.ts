import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pushToolImage } from './images.ts';
import { registryPkiPaths } from './pki.ts';
import { serverDirectory } from './state.ts';

/** Where the push tool reads its client identity; no other PKI file is mounted. */
const certificateMount = '/etc/malm-push';
export const caMount = `${certificateMount}/ca.crt`;
export const clientCertificateMount = `${certificateMount}/client.cert`;
export const clientKeyMount = `${certificateMount}/client.key`;
/** The push tool writes the pushed manifest digest to stdout. */
const digestTarget = '/dev/stdout';
export const digestPattern = /^sha256:[a-f0-9]{64}$/u;
/**
 * skopeo's blob-info cache, kept between copies: it records which local
 * repository already holds a layer, so the next copy mounts it there instead
 * of downloading it again. It holds digests and repository names only.
 */
export const blobCacheDirectory = (): string => join(serverDirectory(), 'skopeo-cache');
const blobCacheMount = '/var/lib/containers/cache';

/** Create the cache as the CLI user right before a skopeo run, so `server down` can delete what root writes inside. */
export const prepareBlobCache = async (): Promise<void> => {
  await mkdir(blobCacheDirectory(), { recursive: true, mode: 0o700 });
};

/**
 * The pinned skopeo tool on the registry's network. The registry demands a
 * client certificate for every request, so the push certificate, its key and
 * the CA are mounted read-only and named only by their mount paths.
 */
const skopeoContainer = (network: string, volumes: readonly string[]): string[] => {
  const paths = registryPkiPaths();
  return [
    'docker',
    'run',
    '--rm',
    '--network',
    network,
    ...[
      ...volumes,
      `${blobCacheDirectory()}:${blobCacheMount}`,
      `${paths.ca}:${caMount}:ro`,
      `${paths.pushCertificate}:${clientCertificateMount}:ro`,
      `${paths.pushKey}:${clientKeyMount}:ro`,
    ].flatMap((volume) => ['--volume', volume]),
    pushToolImage,
  ];
};

/** The pinned skopeo command that copies one image into the local registry and writes the pushed manifest digest to stdout. */
export const skopeoToRegistry = (options: {
  network: string;
  source: string;
  destination: string;
  volumes: readonly string[];
  flags?: readonly string[];
}): string[] => {
  const { network, source, destination, volumes, flags = [] } = options;
  return [
    ...skopeoContainer(network, volumes),
    'copy',
    // Without --quiet, progress lines share stdout with the digest file.
    '--quiet',
    ...flags,
    '--dest-cert-dir',
    certificateMount,
    '--dest-tls-verify=true',
    '--digestfile',
    digestTarget,
    source,
    destination,
  ];
};

/**
 * Read one manifest from the local registry by digest. The registry accepts a
 * manifest only after all its blobs, so success means the whole image is there.
 */
export const skopeoInspectRegistry = (network: string, image: string): string[] => [
  ...skopeoContainer(network, []),
  'inspect',
  '--raw',
  '--cert-dir',
  certificateMount,
  '--tls-verify=true',
  `docker://${image}`,
];
