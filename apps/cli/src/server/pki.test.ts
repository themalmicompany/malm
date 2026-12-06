import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, connect } from 'node:tls';
import { describe, expect, test } from 'vitest';
import {
  ensureServerPki,
  integer,
  lengthBytes,
  objectIdentifier,
  registryCaSecretName,
  registryPushSecretName,
  registrySecretsManifest,
  serverPkiIsValid,
} from './pki.ts';

const temporaryDirectory = async (): Promise<string> =>
  join(await mkdtemp(join(tmpdir(), 'malm-pki-')), 'pki');

const readPem = (directory: string, file: string): Promise<string> =>
  readFile(join(directory, file), 'utf8');

const certificate = async (directory: string, file: string): Promise<X509Certificate> =>
  new X509Certificate(await readPem(directory, file));

/** The same instant for generation and validity checks, so a run is reproducible. */
const now = (): Date => new Date();

const derOf = (pem: string): Buffer =>
  Buffer.from(
    pem
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('-----'))
      .join(''),
    'base64',
  );

/** The certificate's validity window at the one-second precision DER carries. */
const validityWindow = (issued: X509Certificate): { validFrom: string; validTo: string } => ({
  validFrom: new Date(issued.validFrom).toISOString(),
  validTo: new Date(issued.validTo).toISOString(),
});

/** How many non-overlapping times `needle` appears in `haystack`. */
const occurrences = (haystack: Buffer, needle: Buffer): number => {
  let count = 0;
  for (
    let index = haystack.indexOf(needle);
    index !== -1;
    index = haystack.indexOf(needle, index + needle.length)
  ) {
    count += 1;
  }
  return count;
};

/** The serial's content bytes, which follow the v3 version element in the TBS. */
const serialContent = (pem: string): Buffer => {
  const der = derOf(pem);
  const version = der.indexOf(Buffer.from([0xa0, 0x03, 0x02, 0x01, 0x02]));
  if (version === -1) {
    throw new Error('The certificate has no v3 version element.');
  }
  const offset = version + 5;
  return der.subarray(offset + 2, offset + 2 + (der[offset + 1] ?? 0));
};

/** Locate one extension by its DER OID bytes and report whether it carries `critical`. */
const extensionIsCritical = (pem: string, oid: number[]): boolean => {
  const oidBytes = Buffer.from([0x06, oid.length, ...oid]);
  const der = derOf(pem);
  const index = der.indexOf(oidBytes);
  if (index === -1) {
    throw new Error(`Extension ${oid.join('.')} is absent.`);
  }
  const after = index + oidBytes.length;
  return der[after] === 0x01 && der[after + 1] === 0x01 && der[after + 2] === 0xff;
};

const basicConstraints = [0x55, 0x1d, 0x13];
const keyUsage = [0x55, 0x1d, 0x0f];
const subjectAltName = [0x55, 0x1d, 0x11];
const authorityKeyIdentifier = [0x55, 0x1d, 0x23];
const extendedKeyUsage = [0x55, 0x1d, 0x25];

describe('registry PKI generation', () => {
  test('issues a CA that signed every leaf, with the expected identities', async () => {
    const directory = await temporaryDirectory();
    await ensureServerPki({ directory, now: now() });

    const ca = await certificate(directory, 'ca.crt');
    const server = await certificate(directory, 'registry.crt');
    const push = await certificate(directory, 'push.crt');
    const pull = await certificate(directory, 'pull.crt');

    expect(ca.ca).toBe(true);
    expect(server.ca).toBe(false);
    expect(push.ca).toBe(false);
    expect(pull.ca).toBe(false);
    for (const leaf of [server, push, pull]) {
      expect(leaf.checkIssued(ca)).toBe(true);
      expect(leaf.verify(ca.publicKey)).toBe(true);
    }
    expect(server.subjectAltName).toBe(
      'DNS:malm-registry, DNS:k3d-malm-registry, IP Address:127.0.0.1',
    );
    expect(server.subject).toContain('CN=malm-registry');
    expect(push.subject).toContain('CN=malm-registry-push');
    expect(pull.subject).toContain('CN=malm-registry-pull');
    expect(server.issuer).toBe(ca.subject);
    expect(push.keyUsage).toStrictEqual(['1.3.6.1.5.5.7.3.2']);
    expect(server.keyUsage).toStrictEqual(['1.3.6.1.5.5.7.3.1']);
  });

  test('backdates validity five minutes and gives leaves two years under a ten-year CA', async () => {
    const directory = await temporaryDirectory();
    const issuedAt = new Date('2026-03-04T05:06:07.000Z');
    await ensureServerPki({ directory, now: issuedAt });

    const notBefore = new Date(issuedAt.getTime() - 5 * 60 * 1000);
    const caNotAfter = new Date(notBefore.getTime() + 10 * 365 * 24 * 60 * 60 * 1000);
    const leafNotAfter = new Date(notBefore.getTime() + 2 * 365 * 24 * 60 * 60 * 1000);

    expect(validityWindow(await certificate(directory, 'ca.crt'))).toStrictEqual({
      validFrom: notBefore.toISOString(),
      validTo: caNotAfter.toISOString(),
    });
    const leaves = await Promise.all(
      ['registry.crt', 'push.crt', 'pull.crt'].map((file) => certificate(directory, file)),
    );
    for (const leaf of leaves) {
      expect(validityWindow(leaf)).toStrictEqual({
        validFrom: notBefore.toISOString(),
        validTo: leafNotAfter.toISOString(),
      });
    }
  });

  test('marks exactly the critical extensions critical', async () => {
    const directory = await temporaryDirectory();
    await ensureServerPki({ directory, now: now() });
    const caPem = await readPem(directory, 'ca.crt');
    const serverPem = await readPem(directory, 'registry.crt');
    const pushPem = await readPem(directory, 'push.crt');

    expect(extensionIsCritical(caPem, basicConstraints)).toBe(true);
    expect(extensionIsCritical(caPem, keyUsage)).toBe(true);
    expect(derOf(caPem).includes(Buffer.from([0x06, 3, ...subjectAltName]))).toBe(false);

    expect(extensionIsCritical(serverPem, basicConstraints)).toBe(false);
    expect(extensionIsCritical(serverPem, keyUsage)).toBe(true);
    expect(extensionIsCritical(serverPem, subjectAltName)).toBe(false);
    expect(extensionIsCritical(serverPem, extendedKeyUsage)).toBe(false);
    expect(extensionIsCritical(serverPem, authorityKeyIdentifier)).toBe(false);

    expect(extensionIsCritical(pushPem, extendedKeyUsage)).toBe(false);
  });

  test('writes the directory 0700 and every file 0600', async () => {
    const directory = await temporaryDirectory();
    await ensureServerPki({ directory, now: now() });

    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    for (const file of [
      'ca.crt',
      'ca.key',
      'registry.crt',
      'registry.key',
      'push.crt',
      'push.key',
      'pull.crt',
      'pull.key',
    ]) {
      expect((await stat(join(directory, file))).mode & 0o777, file).toBe(0o600);
    }
  });

  test('reuses a complete set so a resume keeps the same CA', async () => {
    const directory = await temporaryDirectory();
    await ensureServerPki({ directory, now: now() });
    const first = await readPem(directory, 'ca.crt');

    const again = await ensureServerPki({ directory, now: now() });

    expect(again.reused).toBe(true);
    expect(await readPem(directory, 'ca.crt')).toBe(first);
  });

  test('regenerates a set with a corrupted leaf', async () => {
    const directory = await temporaryDirectory();
    await ensureServerPki({ directory, now: now() });
    const first = await readPem(directory, 'ca.crt');
    await writeFile(join(directory, 'push.crt'), 'not a certificate\n');

    expect(await serverPkiIsValid({ directory, now: now() })).toBe(false);
    const again = await ensureServerPki({ directory, now: now() });

    expect(again.reused).toBe(false);
    expect(await readPem(directory, 'ca.crt')).not.toBe(first);
  });

  test('regenerates a set whose CA key no longer matches its certificate', async () => {
    const directory = await temporaryDirectory();
    await ensureServerPki({ directory, now: now() });
    const first = await readPem(directory, 'ca.crt');
    await writeFile(join(directory, 'ca.key'), await readPem(directory, 'push.key'));

    expect(await serverPkiIsValid({ directory, now: now() })).toBe(false);
    const again = await ensureServerPki({ directory, now: now() });

    expect(again.reused).toBe(false);
    expect(await readPem(directory, 'ca.crt')).not.toBe(first);
  });

  test('regenerates an expired set', async () => {
    const directory = await temporaryDirectory();
    await ensureServerPki({ directory, now: now() });
    const issued = await certificate(directory, 'ca.crt');

    const afterExpiry = new Date(Date.parse(issued.validTo) + 1000);
    expect(await serverPkiIsValid({ directory, now: afterExpiry })).toBe(false);
    const again = await ensureServerPki({ directory, now: afterExpiry });

    expect(again.reused).toBe(false);
  });
});

describe('DER encoder', () => {
  test('encodes definite lengths in short and long form', () => {
    expect([...lengthBytes(127)]).toStrictEqual([0x7f]);
    expect([...lengthBytes(128)]).toStrictEqual([0x81, 0x80]);
    expect([...lengthBytes(256)]).toStrictEqual([0x82, 0x01, 0x00]);
  });

  test('encodes a minimal positive INTEGER', () => {
    expect([...integer(Buffer.from([0x80]))]).toStrictEqual([0x02, 0x02, 0x00, 0x80]);
    expect([...integer(Buffer.from([0x00, 0x00, 0x7f]))]).toStrictEqual([0x02, 0x01, 0x7f]);
    expect([...integer(Buffer.from([0x01]))]).toStrictEqual([0x02, 0x01, 0x01]);
  });

  test('encodes ecdsa-with-SHA256 as the signature algorithm OID', () => {
    expect([...objectIdentifier('1.2.840.10045.4.3.2')]).toStrictEqual([
      0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02,
    ]);
  });

  test('uses that OID for the TBS and the outer signature, with positive serials', async () => {
    const directory = await temporaryDirectory();
    await ensureServerPki({ directory, now: now() });
    const signatureAlgorithm = objectIdentifier('1.2.840.10045.4.3.2');
    for (const file of ['ca.crt', 'registry.crt', 'push.crt', 'pull.crt']) {
      const pem = await readPem(directory, file);
      expect(occurrences(derOf(pem), signatureAlgorithm), file).toBe(2);
      expect(serialContent(pem)[0], file).toBeLessThan(0x80);
    }
  });
});

describe('registry Secret manifest', () => {
  test('carries the CA and the push certificate and nothing else', async () => {
    const directory = await temporaryDirectory();
    const { pki } = await ensureServerPki({ directory, now: now() });
    const manifest = registrySecretsManifest({
      pki,
      namespace: 'malm',
      labels: { 'malm.io/owner': 'malm-cli' },
    });

    expect(manifest.split('\n---\n')).toHaveLength(2);
    expect(manifest).toContain(`name: ${registryCaSecretName}`);
    expect(manifest).toContain(`name: ${registryPushSecretName}`);
    expect(manifest.match(/^ {2}namespace: malm$/gmu)).toHaveLength(2);
    expect(manifest).toContain('type: Opaque');
    expect(manifest).toContain('type: kubernetes.io/tls');
    expect(manifest).toContain('ca.crt: "-----BEGIN CERTIFICATE-----');
    expect(manifest).toContain('tls.crt: "-----BEGIN CERTIFICATE-----');
    expect(manifest).toContain('tls.key: "-----BEGIN PRIVATE KEY-----');
    expect(manifest).not.toContain(await readPem(directory, 'pull.crt'));
    expect(manifest).not.toContain(await readPem(directory, 'registry.key'));
  });
});

describe('registry mTLS', () => {
  const attempt = (options: {
    port: number;
    ca: string;
    cert?: string;
    key?: string;
  }): Promise<string> =>
    new Promise<string>((resolve) => {
      const socket = connect({
        host: '127.0.0.1',
        port: options.port,
        servername: 'malm-registry',
        ca: options.ca,
        ...(options.cert === undefined ? {} : { cert: options.cert }),
        ...(options.key === undefined ? {} : { key: options.key }),
      });
      let settled = false;
      const settle = (value: string): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(value);
        socket.destroy();
      };
      socket.once('data', () => {
        settle('accepted');
      });
      socket.once('error', (error: Error) => {
        settle(`refused: ${error.message}`);
      });
      socket.once('close', () => {
        settle('refused');
      });
      socket.setTimeout(5000, () => {
        settle('refused: timeout');
      });
    });

  test('accepts the push and pull certificates and refuses a missing or foreign one', async () => {
    const directory = await temporaryDirectory();
    const { pki } = await ensureServerPki({ directory, now: now() });
    const pull = {
      certificate: await readPem(directory, 'pull.crt'),
      key: await readPem(directory, 'pull.key'),
    };
    const server = createServer(
      {
        key: await readPem(directory, 'registry.key'),
        cert: await readPem(directory, 'registry.crt'),
        ca: pki.caCertificate,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (socket) => {
        socket.end('ok');
      },
    );
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('The TLS server did not bind a port.');
    }
    try {
      expect(
        await attempt({
          port: address.port,
          ca: pki.caCertificate,
          cert: pki.pushCertificate,
          key: pki.pushKey,
        }),
      ).toBe('accepted');
      expect(
        await attempt({
          port: address.port,
          ca: pki.caCertificate,
          cert: pull.certificate,
          key: pull.key,
        }),
      ).toBe('accepted');
      expect(await attempt({ port: address.port, ca: pki.caCertificate })).toMatch(/^refused/u);

      const other = await ensureServerPki({ directory: await temporaryDirectory() });
      expect(
        await attempt({
          port: address.port,
          ca: pki.caCertificate,
          cert: other.pki.pushCertificate,
          key: other.pki.pushKey,
        }),
      ).toMatch(/^refused/u);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
