import { createServer as createTlsServer } from 'node:https';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { expect, test } from 'vitest';
import { createHttpClient, readHttpBody } from './client.ts';

test('bodyless requests omit content type while explicit JSON and binary types survive', async () => {
  const server = createServer((request, reply) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: unknown) => {
      expect.assert(chunk instanceof Uint8Array);
      chunks.push(Buffer.from(chunk));
    });
    request.on('end', () => {
      reply.setHeader('Content-Type', 'application/json');
      reply.end(
        JSON.stringify({
          method: request.method,
          content_type: request.headers['content-type'] ?? null,
          body: Buffer.concat(chunks).toString(),
        }),
      );
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    expect.assert(address && typeof address !== 'string');
    const request = createHttpClient(`http://127.0.0.1:${String(address.port)}`);
    const options = [
      { method: 'POST' as const },
      { method: 'PUT' as const },
      { method: 'GET' as const },
      { method: 'POST' as const, body: '{}', headers: { 'Content-Type': 'application/json' } },
      {
        method: 'PUT' as const,
        body: Readable.from([Buffer.from('binary')]),
        headers: { 'Content-Type': 'application/octet-stream' },
      },
    ];
    const results = [];
    for (const option of options) {
      const response = await request('/observe', option);
      results.push(JSON.parse((await readHttpBody(response.body, 1024)).toString()));
    }
    expect(results).toStrictEqual([
      { method: 'POST', content_type: null, body: '' },
      { method: 'PUT', content_type: null, body: '' },
      { method: 'GET', content_type: null, body: '' },
      { method: 'POST', content_type: 'application/json', body: '{}' },
      { method: 'PUT', content_type: 'application/octet-stream', body: 'binary' },
    ]);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }
});

test('pinned TLS destination preserves host identity, rejects mismatched certificates and never follows redirects', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-http-tls-'));
  try {
    const key = join(directory, 'key.pem'),
      cert = join(directory, 'cert.pem'),
      config = join(directory, 'openssl.cnf');
    await writeFile(
      config,
      '[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=DNS:pinned.example\n',
    );
    await promisify(execFile)('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=pinned.example',
      '-config',
      config,
    ]);
    const ca = await readFile(cert, 'utf8');
    const server = createTlsServer({ key: await readFile(key), cert: ca }, (request, reply) => {
      expect(request.headers.host).toMatch(/^pinned\.example:/u);
      reply
        .writeHead(302, { location: 'https://other.example/credential-leak' })
        .end('not followed');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      expect.assert(address && typeof address !== 'string');
      const origin = `https://pinned.example:${String(address.port)}`;
      const response = await createHttpClient(origin, ca, { address: '127.0.0.1', family: 4 })('/');
      expect({
        status: response.status,
        body: (await readHttpBody(response.body, 1024)).toString(),
      }).toStrictEqual({ status: 302, body: 'not followed' });
      await expect(
        createHttpClient(`https://wrong.example:${String(address.port)}`, ca, {
          address: '127.0.0.1',
          family: 4,
        })('/'),
      ).rejects.toThrow();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
