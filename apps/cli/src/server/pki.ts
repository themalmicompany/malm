import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { chmod, mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../files.ts';
import { serverError } from './failures.ts';
import { serverDirectory } from './state.ts';

/**
 * The registry PKI this CLI creates for a local k3d cluster: one CA, the
 * registry's own server certificate, and separate push and pull client
 * certificates. Files live next to the dedicated kubeconfig and never leave
 * this machine except as the two Secrets below.
 */
export const serverPkiDirectory = (): string => join(serverDirectory(), 'pki');

/** The two Secrets that carry registry material, and only into the `malm` namespace. */
export const registryCaSecretName = 'malm-registry-ca';
export const registryPushSecretName = 'malm-registry-push';

/** The registry name in-cluster and the k3d container that serves it. */
export const serverRegistry = 'malm-registry';
export const registryHost = `k3d-${serverRegistry}`;
const registryDnsNames = [serverRegistry, registryHost] as const;
const registryIp = '127.0.0.1';

/**
 * The k3d container and port containerd pulls from. It matches the server
 * certificate's SAN, and is the only mirror `registries.yaml` names.
 */
export const localRegistryAddress = `${registryHost}:5000`;

/** Where the registry container reads its own config and certificate files. */
const registryConfigMount = '/etc/docker/registry/config.yml';
const registryCertificateMount = '/certs';

/** Where each node reads the CA and pull certificate; nothing else is mounted. */
const nodeCertificateMount = '/etc/malm-registry';

const caCertificateFile = 'ca.crt';
const caKeyFile = 'ca.key';
const caFiles = { certificate: caCertificateFile, key: caKeyFile } as const;
const serverFiles = { certificate: 'registry.crt', key: 'registry.key' } as const;
const pushFiles = { certificate: 'push.crt', key: 'push.key' } as const;
const pullFiles = { certificate: 'pull.crt', key: 'pull.key' } as const;

const registryConfigFile = 'registry-config.yml';
const registriesConfigFile = 'registries.yaml';
/** Where the k3d tool container reads the node pull config it merges into each node. */
export const registriesConfigMount = `/${registriesConfigFile}`;

/** Every path the k3d registry and nodes mount, so one owner names the files. */
export const registryPkiPaths = (directory: string = serverPkiDirectory()) => ({
  directory,
  config: join(directory, registryConfigFile),
  registries: join(directory, registriesConfigFile),
  ca: join(directory, caCertificateFile),
  certificate: join(directory, serverFiles.certificate),
  key: join(directory, serverFiles.key),
  // The controller's identity for pushes from this machine; never mounted into
  // the registry, the nodes or a trial pod.
  pushCertificate: join(directory, pushFiles.certificate),
  pushKey: join(directory, pushFiles.key),
  pullCertificate: join(directory, pullFiles.certificate),
  pullKey: join(directory, pullFiles.key),
});

/**
 * The registry container's config and server certificate, read-only. The CA
 * key, the push certificate and the pull certificate are never mounted here.
 */
export const registryContainerMounts = (directory: string = serverPkiDirectory()): string[] => {
  const paths = registryPkiPaths(directory);
  return [
    `${paths.config}:${registryConfigMount}:ro`,
    `${paths.ca}:${registryCertificateMount}/${caCertificateFile}:ro`,
    `${paths.certificate}:${registryCertificateMount}/${serverFiles.certificate}:ro`,
    `${paths.key}:${registryCertificateMount}/${serverFiles.key}:ro`,
  ];
};

/** The CA and pull certificate every node's containerd needs, and nothing else. */
export const nodeRegistryMounts = (
  nodeFilter: string,
  directory: string = serverPkiDirectory(),
): string[] => {
  const paths = registryPkiPaths(directory);
  return (
    [
      [paths.ca, caCertificateFile],
      [paths.pullCertificate, pullFiles.certificate],
      [paths.pullKey, pullFiles.key],
    ] as const
  ).map(([source, name]) => `${source}:${nodeCertificateMount}/${name}:ro@${nodeFilter}`);
};

/**
 * The `registry:2` config. TLS with a client CA is the only change from the
 * image default, so every request, pulls included, needs a client certificate.
 */
const registryConfigDocument = [
  'version: 0.1',
  'storage:',
  '  filesystem:',
  '    rootdirectory: /var/lib/registry',
  'http:',
  '  addr: :5000',
  '  tls:',
  `    certificate: ${registryCertificateMount}/${serverFiles.certificate}`,
  `    key: ${registryCertificateMount}/${serverFiles.key}`,
  '    clientcas:',
  `      - ${registryCertificateMount}/${caCertificateFile}`,
  '',
].join('\n');

/** What each node's containerd uses to pull from this cluster's registry over TLS. */
const registriesConfigDocument = [
  'mirrors:',
  `  ${localRegistryAddress}:`,
  `    endpoint: [https://${localRegistryAddress}]`,
  'configs:',
  `  ${localRegistryAddress}:`,
  '    tls:',
  `      ca_file: ${nodeCertificateMount}/${caCertificateFile}`,
  `      cert_file: ${nodeCertificateMount}/${pullFiles.certificate}`,
  `      key_file: ${nodeCertificateMount}/${pullFiles.key}`,
  '',
].join('\n');

/** Every leaf pair, in the order `generatePki` writes them. */
const leafFiles = [serverFiles, pushFiles, pullFiles] as const;

/** Every file in a complete set. */
const pkiFiles = [...leafFiles, caFiles] as const;

/** The two client identities: push for the controller, pull for the trial nodes. */
const clientFiles = [
  { subject: 'malm-registry-push', files: pushFiles },
  { subject: 'malm-registry-pull', files: pullFiles },
] as const;

/** The material a Secret manifest needs; key files stay on disk. */
export type RegistryPki = {
  directory: string;
  caCertificate: string;
  pushCertificate: string;
  pushKey: string;
};

type CertificatePair = {
  certificate: string;
  key: string;
};

const ecAlgorithm = '1.2.840.10045.4.3.2'; // ecdsa-with-SHA256
const commonName = '2.5.4.3';
const extensionIds = {
  subjectKeyIdentifier: '2.5.29.14',
  keyUsage: '2.5.29.15',
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  authorityKeyIdentifier: '2.5.29.35',
  extendedKeyUsage: '2.5.29.37',
} as const;
const extendedKeyUsageIds = {
  serverAuth: '1.3.6.1.5.5.7.3.1',
  clientAuth: '1.3.6.1.5.5.7.3.2',
} as const;

/*
 * A DER writer for the handful of shapes one X.509 certificate needs. It is
 * deliberately not a general ASN.1 library: each helper emits one tag, and the
 * certificate builder below is the only caller.
 */

export const lengthBytes = (length: number): Buffer => {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining = Math.floor(remaining / 0x100);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};

const tlv = (tag: number, content: Buffer): Buffer =>
  Buffer.concat([Buffer.from([tag]), lengthBytes(content.length), content]);

const seq = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts));
const setName = (...parts: Buffer[]): Buffer => tlv(0x31, Buffer.concat(parts));
const octetString = (value: Buffer): Buffer => tlv(0x04, value);
const boolean = (value: boolean): Buffer => tlv(0x01, Buffer.from([value ? 0xff : 0x00]));
const utf8String = (value: string): Buffer => tlv(0x0c, Buffer.from(value, 'utf8'));
const bitString = (value: Buffer, unusedBits = 0): Buffer =>
  tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), value]));
/** A positive INTEGER, encoding the given unsigned bytes. */
export const integer = (value: Buffer): Buffer => {
  const firstSignificant = value.findIndex((byte) => byte !== 0);
  const unsigned = firstSignificant === -1 ? Buffer.from([0]) : value.subarray(firstSignificant);
  return tlv(
    0x02,
    (unsigned[0] ?? 0) >= 0x80 ? Buffer.concat([Buffer.from([0]), unsigned]) : unsigned,
  );
};
const smallInteger = (value: number): Buffer => integer(Buffer.from([value]));
/** A context tag: constructed for EXPLICIT wrappers and extensions, primitive otherwise. */
const contextTag = (tag: number, content: Buffer, constructed: boolean): Buffer =>
  tlv((constructed ? 0xa0 : 0x80) + tag, content);

export const objectIdentifier = (dotted: string): Buffer => {
  const [first = '', second = '', ...rest] = dotted.split('.');
  const bytes: number[] = [Number(first) * 40 + Number(second)];
  for (const part of rest) {
    let remaining = Number(part);
    const chunk: number[] = [remaining & 0x7f];
    remaining = Math.floor(remaining / 0x80);
    while (remaining > 0) {
      chunk.unshift((remaining & 0x7f) | 0x80);
      remaining = Math.floor(remaining / 0x80);
    }
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
};

/** A single-CN Name; issuer and subject are both one relative distinguished name. */
const name = (commonNameValue: string): Buffer =>
  seq(setName(seq(objectIdentifier(commonName), utf8String(commonNameValue))));

/** UTCTime in `YYMMDDHHMMSSZ`; every validity here is before 2050. */
const utcTime = (date: Date): Buffer => {
  const iso = date.toISOString();
  const value = `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return tlv(0x17, Buffer.from(value, 'ascii'));
};

const signatureAlgorithm = seq(objectIdentifier(ecAlgorithm));

/**
 * RFC 5280 method 1: SHA-1 over the DER subjectPublicKey. A P-256 SPKI ends
 * with the 65-byte uncompressed point, `04 || x || y`.
 */
const keyIdentifier = (publicKey: KeyObject): Buffer =>
  createHash('sha1')
    .update(publicKey.export({ type: 'spki', format: 'der' }).subarray(-65))
    .digest();

const extension = (id: string, value: Buffer, critical = false): Buffer =>
  seq(objectIdentifier(id), ...(critical ? [boolean(true)] : []), octetString(value));

const basicConstraints = (authority: boolean): Buffer => seq(...(authority ? [boolean(true)] : []));

/** `digitalSignature` is bit 0; `keyCertSign` and `cRLSign` are bits 5 and 6. */
const keyUsage = (usage: 'certificate' | 'signature'): Buffer =>
  usage === 'certificate' ? bitString(Buffer.from([0x06]), 1) : bitString(Buffer.from([0x80]), 7);

export type PkiOptions = {
  directory?: string;
  /** Fixed for tests; a certificate set is valid only at the same clock. */
  now?: Date;
};

const pem = (label: string, der: Buffer): string => {
  const body = der
    .toString('base64')
    .replaceAll(/(.{64})/gu, '$1\n')
    .replace(/\n$/u, '');
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
};

const privateKeyPem = (key: KeyObject): string => {
  const exported = key.export({ type: 'pkcs8', format: 'pem' });
  return typeof exported === 'string' ? exported : exported.toString('utf8');
};

type Issuer = {
  commonNameValue: string;
  key: KeyObject;
};

type KeyPair = { privateKey: KeyObject; publicKey: KeyObject };

/**
 * Build and sign one v3 certificate pair. The TBS is assembled field by field
 * and signed as a DER blob, so the signature comes back already DER-encoded.
 */
const issueCertificatePair = (options: {
  subject: string;
  issuer: Issuer;
  keys: KeyPair;
  notBefore: Date;
  notAfter: Date;
  extensions: Buffer[];
}): CertificatePair => {
  const serial = randomBytes(16);
  // A positive 16-byte serial: clear the sign bit and never encode zero.
  serial[0] = (serial[0] ?? 0) & 0x7f;
  if (serial[0] === 0) {
    serial[0] = 1;
  }
  const tbs = seq(
    contextTag(0, smallInteger(2), true), // v3
    integer(serial),
    signatureAlgorithm,
    name(options.issuer.commonNameValue),
    seq(utcTime(options.notBefore), utcTime(options.notAfter)),
    name(options.subject),
    options.keys.publicKey.export({ type: 'spki', format: 'der' }),
    contextTag(3, seq(...options.extensions), true),
  );
  const signature = sign('sha256', tbs, options.issuer.key);
  return {
    certificate: pem('CERTIFICATE', seq(tbs, signatureAlgorithm, bitString(signature))),
    key: privateKeyPem(options.keys.privateKey),
  };
};

const caExtensions = (subjectKeyId: Buffer): Buffer[] => [
  extension(extensionIds.basicConstraints, basicConstraints(true), true),
  extension(extensionIds.keyUsage, keyUsage('certificate'), true),
  extension(extensionIds.subjectKeyIdentifier, octetString(subjectKeyId)),
];

/** Extensions shared by every leaf: it is not a CA and may only sign. */
const leafExtensions = (issuerKeyId: Buffer): Buffer[] => [
  extension(extensionIds.basicConstraints, basicConstraints(false)),
  extension(extensionIds.keyUsage, keyUsage('signature'), true),
  extension(extensionIds.authorityKeyIdentifier, seq(contextTag(0, issuerKeyId, false))),
];

const subjectAltName = (): Buffer =>
  seq(
    ...registryDnsNames.map((dns) => contextTag(2, Buffer.from(dns, 'ascii'), false)),
    contextTag(7, Buffer.from(registryIp.split('.').map(Number)), false),
  );

const extendedKeyUsage = (purpose: 'serverAuth' | 'clientAuth'): Buffer =>
  seq(objectIdentifier(extendedKeyUsageIds[purpose]));

const directoryMode = 0o700;
const fileMode = 0o600;
const leafLifetimeMs = 2 * 365 * 24 * 60 * 60 * 1000;

/**
 * Write the registry's own config and the node pull config. They name the
 * certificate files this directory holds, so they are rewritten with every
 * ensure, including when the certificates are reused.
 */
const writeRegistryConfiguration = async (directory: string): Promise<void> => {
  await writeFileAtomic(join(directory, registryConfigFile), registryConfigDocument);
  await writeFileAtomic(join(directory, registriesConfigFile), registriesConfigDocument);
};

const fileModesArePrivate = async (directory: string): Promise<boolean> => {
  const directoryEntry = await stat(directory);
  if ((directoryEntry.mode & 0o777) !== directoryMode) {
    return false;
  }
  const files = pkiFiles.flatMap(({ certificate, key }) => [certificate, key]);
  const entries = await Promise.all(files.map((file) => stat(join(directory, file))));
  return entries.every((entry) => (entry.mode & 0o777) === fileMode);
};

const isCurrentlyValid = (certificate: X509Certificate, now: Date): boolean =>
  Date.parse(certificate.validFrom) <= now.getTime() &&
  Date.parse(certificate.validTo) > now.getTime();

const matchesKey = (certificate: X509Certificate, key: KeyObject): boolean => {
  const fromKey = createPublicKey(key).export({ type: 'spki', format: 'der' });
  return fromKey.equals(certificate.publicKey.export({ type: 'spki', format: 'der' }));
};

const parseCertificate = (contents: string): X509Certificate | undefined => {
  try {
    return new X509Certificate(contents);
  } catch {
    return undefined;
  }
};

const parseKey = (contents: string): KeyObject | undefined => {
  try {
    return createPrivateKey(contents);
  } catch {
    return undefined;
  }
};

const readPki = async (directory: string): Promise<RegistryPki> => ({
  directory,
  caCertificate: await readFile(join(directory, caCertificateFile), 'utf8'),
  pushCertificate: await readFile(join(directory, pushFiles.certificate), 'utf8'),
  pushKey: await readFile(join(directory, pushFiles.key), 'utf8'),
});

type KeyedLeaf = { certificate: string; key: string };

const leafIsValid = (leaf: KeyedLeaf, ca: X509Certificate, now: Date): boolean => {
  const certificate = parseCertificate(leaf.certificate);
  const key = parseKey(leaf.key);
  return (
    certificate !== undefined &&
    key !== undefined &&
    !certificate.ca &&
    certificate.checkIssued(ca) &&
    certificate.verify(ca.publicKey) &&
    isCurrentlyValid(certificate, now) &&
    matchesKey(certificate, key)
  );
};

/**
 * Whether the directory holds a complete set issued by one live CA. A corrupted
 * file, a foreign issuer, an expired certificate or a CA key that no longer
 * matches its certificate is not a set to reuse.
 */
export const serverPkiIsValid = async (options: PkiOptions = {}): Promise<boolean> => {
  const directory = options.directory ?? serverPkiDirectory();
  const now = options.now ?? new Date();
  try {
    const ca = parseCertificate(await readFile(join(directory, caCertificateFile), 'utf8'));
    const caKey = parseKey(await readFile(join(directory, caKeyFile), 'utf8'));
    if (
      ca === undefined ||
      caKey === undefined ||
      !ca.ca ||
      !isCurrentlyValid(ca, now) ||
      !matchesKey(ca, caKey)
    ) {
      return false;
    }
    const leaves = await Promise.all(
      leafFiles.map(async (files) => ({
        certificate: await readFile(join(directory, files.certificate), 'utf8'),
        key: await readFile(join(directory, files.key), 'utf8'),
      })),
    );
    if (!leaves.every((leaf) => leafIsValid(leaf, ca, now))) {
      return false;
    }
    return await fileModesArePrivate(directory);
  } catch {
    return false;
  }
};

const generatePki = async (directory: string, now: Date): Promise<void> => {
  await mkdir(directory, { recursive: true, mode: directoryMode });
  await chmod(directory, directoryMode);
  const caKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const caKeyId = keyIdentifier(caKeys.publicKey);
  const issuer: Issuer = { commonNameValue: 'malm-registry-ca', key: caKeys.privateKey };
  const notBefore = new Date(now.getTime() - 5 * 60 * 1000);
  const caNotAfter = new Date(notBefore.getTime() + 10 * 365 * 24 * 60 * 60 * 1000);
  const leafNotAfter = new Date(notBefore.getTime() + leafLifetimeMs);
  const leaf = (subject: string, extra: Buffer[]): CertificatePair =>
    issueCertificatePair({
      subject,
      issuer,
      notBefore,
      notAfter: leafNotAfter,
      keys: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }),
      extensions: [...leafExtensions(caKeyId), ...extra],
    });
  const clientAuthentication = [
    extension(extensionIds.extendedKeyUsage, extendedKeyUsage('clientAuth')),
  ];

  const ca = issueCertificatePair({
    subject: issuer.commonNameValue,
    issuer,
    notBefore,
    notAfter: caNotAfter,
    keys: caKeys,
    extensions: caExtensions(caKeyId),
  });
  const issued = [
    {
      files: serverFiles,
      pair: leaf('malm-registry', [
        extension(extensionIds.extendedKeyUsage, extendedKeyUsage('serverAuth')),
        extension(extensionIds.subjectAltName, subjectAltName()),
      ]),
    },
    ...clientFiles.map((client) => ({
      files: client.files,
      pair: leaf(client.subject, clientAuthentication),
    })),
    { files: caFiles, pair: ca },
  ];

  // The CA pair is written last; an interrupted write leaves a set the
  // validity check rejects (leaves unsigned by the old CA, or a mismatched CA key).
  for (const { files, pair } of issued) {
    await writeFileAtomic(join(directory, files.certificate), pair.certificate);
    await writeFileAtomic(join(directory, files.key), pair.key);
  }
};

/**
 * Reuse the recorded set, or write a new one, and write the registry and node
 * configuration that names its files. The caller records that the PKI exists
 * only after this returns, so a failed write leaves nothing to clean up.
 */
export const ensureServerPki = async (
  options: PkiOptions = {},
): Promise<{ pki: RegistryPki; reused: boolean }> => {
  const directory = options.directory ?? serverPkiDirectory();
  const now = options.now ?? new Date();
  try {
    const reused = await serverPkiIsValid({ directory, now });
    if (!reused) {
      await generatePki(directory, now);
    }
    await writeRegistryConfiguration(directory);
    return { pki: await readPki(directory), reused };
  } catch {
    throw serverError(
      'REGISTRY_PKI_FAILED',
      'The local registry certificates could not be created.',
      `Check that ${directory} is writable by this account, then run malm server up again.`,
    );
  }
};

/**
 * Strip any PEM block from captured tool output, so certificate or key material
 * a failing tool echoes back never reaches an error or a log.
 */
export const redactPem = (text: string): string =>
  text.replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/gu, '[redacted]');

const secretDocument = (options: {
  name: string;
  namespace: string;
  type: 'Opaque' | 'kubernetes.io/tls';
  labels: Record<string, string>;
  stringData: Record<string, string>;
}): string =>
  [
    'apiVersion: v1',
    'kind: Secret',
    'metadata:',
    `  name: ${options.name}`,
    `  namespace: ${options.namespace}`,
    '  labels:',
    ...Object.entries(options.labels).map(
      ([label, value]) => `    ${label}: ${JSON.stringify(value)}`,
    ),
    `type: ${options.type}`,
    'stringData:',
    // JSON string literals are valid YAML scalars, so a PEM keeps its newlines
    // without block-scalar indentation rules.
    ...Object.entries(options.stringData).map(
      ([key, value]) => `  ${key}: ${JSON.stringify(value)}`,
    ),
  ].join('\n');

/**
 * The two Secrets for the controller namespace, both applied from kubectl's
 * stdin: the CA certificate and the push client certificate. The pull
 * certificate and the registry's server key never enter a Secret.
 */
export const registrySecretsManifest = (options: {
  pki: RegistryPki;
  namespace: string;
  labels: Record<string, string>;
}): string =>
  [
    secretDocument({
      name: registryCaSecretName,
      namespace: options.namespace,
      type: 'Opaque',
      labels: options.labels,
      stringData: { [caCertificateFile]: options.pki.caCertificate },
    }),
    '---',
    secretDocument({
      name: registryPushSecretName,
      namespace: options.namespace,
      type: 'kubernetes.io/tls',
      labels: options.labels,
      stringData: {
        'tls.crt': options.pki.pushCertificate,
        'tls.key': options.pki.pushKey,
      },
    }),
    '',
  ].join('\n');
