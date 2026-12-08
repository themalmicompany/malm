import { createServer } from 'node:http';
import { createObjectStore } from '../../packages/object-storage/src/objects.ts';
import { host } from './controller-capture.host.fixture.ts';
import { bucket } from './controller-capture.constants.fixture.ts';

export const startFakeS3 = async () => {
  const objects = new Map<string, Buffer>();
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const key = decodeURIComponent(path.slice(bucket.length + 2));
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method === 'PUT') {
        if (host.storeFailure && key.includes(host.storeFailure)) {
          host.storeFailure = undefined;
          response.writeHead(500, { 'content-type': 'application/xml' });
          response.end('<Error><Code>InternalError</Code><Message>fixture</Message></Error>');
          return;
        }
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
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Fake S3 did not bind a TCP port.');
  }
  const endpoint = `http://127.0.0.1:${String(address.port)}`;
  const fake = createObjectStore({
    endpoint,
    region: 'test',
    accessKeyId: 'test',
    secretAccessKey: 'test',
  });
  return {
    store: fake,
    endpoint,
    close: async () => {
      fake.close();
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
