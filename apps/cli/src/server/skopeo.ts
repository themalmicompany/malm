import { pushToolImage } from './images.ts';
import { registryPkiPaths } from './pki.ts';

/** Where the push tool reads its client identity; no other PKI file is mounted. */
const certificateMount = '/etc/malm-push';
export const caMount = `${certificateMount}/ca.crt`;
export const clientCertificateMount = `${certificateMount}/client.cert`;
export const clientKeyMount = `${certificateMount}/client.key`;
/** The push tool writes the pushed manifest digest to stdout. */
const digestTarget = '/dev/stdout';
export const digestPattern = /^sha256:[a-f0-9]{64}$/u;

/**
 * The pinned skopeo command that copies one image into the local registry. The
 * registry demands a client certificate for every request, so the push
 * certificate, its key and the CA are mounted read-only and named only by their
 * mount paths. The tool writes the pushed manifest digest to stdout.
 */
export const skopeoToRegistry = (options: {
  network: string;
  source: string;
  destination: string;
  volumes: readonly string[];
  flags?: readonly string[];
}): string[] => {
  const { network, source, destination, volumes, flags = [] } = options;
  const paths = registryPkiPaths();
  return [
    'docker',
    'run',
    '--rm',
    '--network',
    network,
    ...[
      ...volumes,
      `${paths.ca}:${caMount}:ro`,
      `${paths.pushCertificate}:${clientCertificateMount}:ro`,
      `${paths.pushKey}:${clientKeyMount}:ro`,
    ].flatMap((volume) => ['--volume', volume]),
    pushToolImage,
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
