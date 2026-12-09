import { createServer } from 'node:http';
import { createObjectStore } from '../../../packages/object-storage/src/objects.ts';

/**
 * HTTP-backed fake S3 keyed by `bucket/key`. It accepts PUT/GET so the real
 * object-store client exercises staging, seal and verified reads.
 */
export const startFakeS3 = async () => {
  const objects = new Map<string, Buffer>();
  const puts: { bucket: string; key: string; ifNoneMatch: string | undefined }[] = [];
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const [, bucket = '', ...rest] = path.split('/');
    const key = `${bucket}/${decodeURIComponent(rest.join('/'))}`;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method === 'PUT') {
        puts.push({ bucket, key, ifNoneMatch: request.headers['if-none-match'] });
        if (request.headers['if-none-match'] === '*' && objects.has(key)) {
          response.writeHead(412, { 'content-type': 'application/xml' });
          response.end('<Error><Code>PreconditionFailed</Code><Message>exists</Message></Error>');
          return;
        }
        objects.set(key, Buffer.concat(chunks));
        response.writeHead(200);
        response.end();
        return;
      }
      if (request.method === 'GET') {
        const stored = objects.get(key);
        if (!stored) {
          response.writeHead(404, { 'content-type': 'application/xml' });
          response.end('<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>');
          return;
        }
        response.writeHead(200, { 'content-length': String(stored.byteLength) });
        response.end(stored);
        return;
      }
      response.writeHead(405);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Fake S3 did not bind a TCP port.');
  }
  const store = createObjectStore({
    endpoint: `http://127.0.0.1:${String(address.port)}`,
    region: 'test',
    accessKeyId: 'test',
    secretAccessKey: 'test',
  });
  return {
    store,
    puts,
    seed: (bucket: string, key: string, bytes: Buffer) => objects.set(`${bucket}/${key}`, bytes),
    close: async () => {
      store.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        }),
      );
    },
  };
};
