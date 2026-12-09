import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { ZodError } from 'zod';
import { createObjectStore } from './objects.ts';
import { objectReferenceSchema } from './objects.schema.ts';

const bucket = 'malm-tests';
const key = 'orgs/o/evaluations/e/manifest.json';
const stagingKey = `orgs/o/evaluations/e/executions/x/staging/trials/t/0/${'a'.repeat(64)}/1/result`;

const startFakeS3 = async (options: { timeoutMs?: number; stallGets?: boolean } = {}) => {
  const objects = new Map<string, Buffer>();
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const name = decodeURIComponent(path.slice(bucket.length + 2));
    requests.push(`${request.method ?? ''} ${name}`);
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const stored = objects.get(name);
      if (request.method === 'PUT') {
        objects.set(name, Buffer.concat(chunks));
        response.writeHead(200);
        response.end();
      } else if (request.method === 'DELETE') {
        objects.delete(name);
        response.writeHead(204);
        response.end();
      } else if (options.stallGets) {
        // Headers and one byte go out, so the read stalls inside the body.
        response.writeHead(200, { 'content-length': '10' });
        response.write('{');
      } else if (stored) {
        response.writeHead(200, { 'content-length': String(stored.byteLength) });
        response.end(stored);
      } else {
        response.writeHead(404, { 'content-type': 'application/xml' });
        response.end('<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>');
      }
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
    operationTimeoutMs: options.timeoutMs,
  });
  const close = async () => {
    store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  };
  closers.push(close);
  return { store, objects, requests };
};
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const sha256 = (body: Buffer) => createHash('sha256').update(body).digest('hex');
// Any stored JSON shape works; a reference is a small strict schema this package already owns.
const valueSchema = objectReferenceSchema;
const value = { bucket, key: 'inputs' };
const valueBody = Buffer.from(JSON.stringify(value));

test('JSON written by putJson reads back through its schema and is sealed by digest', async () => {
  const fake = await startFakeS3();
  await expect(fake.store.putJson({ bucket, key }, value)).resolves.toStrictEqual({
    bucket,
    key,
    bytes: valueBody.byteLength,
    sha256: sha256(valueBody),
  });
  expect(fake.objects.get(key)).toStrictEqual(valueBody);
  await expect(fake.store.readJson({ bucket, key }, valueSchema)).resolves.toStrictEqual(value);
});

test('putJson refuses a value over its limit before any request', async () => {
  const fake = await startFakeS3();
  const large = { bucket, key: 'x'.repeat(262144) };
  await expect(fake.store.putJson({ bucket, key }, large)).rejects.toMatchObject({
    code: 'object_metadata_too_large',
  });
  await expect(fake.store.putJson({ bucket, key }, value, { maxBytes: 8 })).rejects.toMatchObject({
    code: 'object_metadata_too_large',
  });
  expect(fake.requests).toStrictEqual([]);
  await expect(
    fake.store.putJson({ bucket, key }, large, { maxBytes: 2 * 1024 ** 2 }),
  ).resolves.toMatchObject({
    key,
  });
});

test('readJson refuses an object over its limit', async () => {
  const fake = await startFakeS3();
  fake.objects.set(key, Buffer.from(JSON.stringify({ bucket, key: 'x'.repeat(262144) })));
  await expect(fake.store.readJson({ bucket, key }, valueSchema)).rejects.toMatchObject({
    code: 'object_metadata_too_large',
  });
  fake.objects.set(key, valueBody);
  await expect(
    fake.store.readJson({ bucket, key }, valueSchema, { maxBytes: 8 }),
  ).rejects.toMatchObject({
    code: 'object_metadata_too_large',
  });
  await expect(
    fake.store.readJson({ bucket, key }, valueSchema, { maxBytes: valueBody.byteLength }),
  ).resolves.toStrictEqual(value);
});

test.each([
  ['invalid JSON', '{"bucket":'],
  ['a schema mismatch', '{"bucket":1}'],
])('readJson reports %s as corrupt metadata', async (_name, stored) => {
  const fake = await startFakeS3();
  fake.objects.set(key, Buffer.from(stored));
  await expect(fake.store.readJson({ bucket, key }, valueSchema)).rejects.toMatchObject({
    code: 'object_metadata_corrupt',
  });
});

test('readJson drops a stored __proto__ key before the schema sees it', async () => {
  const fake = await startFakeS3();
  fake.objects.set(
    key,
    Buffer.from(`{"__proto__":{"polluted":true},${valueBody.toString().slice(1)}`),
  );
  await expect(fake.store.readJson({ bucket, key }, valueSchema.strict())).resolves.toStrictEqual(
    value,
  );
});

test('readJson reports a missing object', async () => {
  const fake = await startFakeS3();
  await expect(fake.store.readJson({ bucket, key }, valueSchema)).rejects.toMatchObject({
    code: 'object_not_found',
  });
});

test('JSON limits outside 1 byte to 2 MiB are refused', async () => {
  const fake = await startFakeS3();
  await expect(fake.store.putJson({ bucket, key }, {}, { maxBytes: 0 })).rejects.toBeInstanceOf(
    ZodError,
  );
  await expect(
    fake.store.readJson({ bucket, key }, valueSchema, { maxBytes: 2 * 1024 ** 2 + 1 }),
  ).rejects.toBeInstanceOf(ZodError);
  expect(fake.requests).toStrictEqual([]);
});

test('readJson stops on the caller signal and on the store timeout', async () => {
  const stalled = await startFakeS3({ stallGets: true });
  const controller = new AbortController();
  const read = stalled.store.readJson({ bucket, key }, valueSchema, { signal: controller.signal });
  await vi.waitFor(() => {
    expect(stalled.requests).toStrictEqual([`GET ${key}`]);
  });
  controller.abort();
  await expect(read).rejects.toMatchObject({ code: 'object_store_cancelled' });
  const timed = await startFakeS3({ stallGets: true, timeoutMs: 50 });
  await expect(timed.store.readJson({ bucket, key }, valueSchema)).rejects.toMatchObject({
    code: 'object_store_timeout',
  });
});

test('staging writes, seals and deletes keep to their key spaces', async () => {
  const fake = await startFakeS3();
  const body = Buffer.from('evidence');
  const object = { bucket, key, bytes: body.byteLength, sha256: sha256(body) };
  const source = Readable.from([body]);
  await expect(fake.store.writeStaging(object, source)).rejects.toMatchObject({
    code: 'object_conflict',
  });
  expect(source.destroyed).toBe(true);
  await expect(fake.store.seal(object, key)).rejects.toMatchObject({ code: 'object_conflict' });
  await expect(fake.store.seal({ ...object, key: stagingKey }, stagingKey)).rejects.toMatchObject({
    code: 'object_conflict',
  });
  const sealedKey = stagingKey.replace('/staging/', '/');
  await expect(fake.store.deleteStaging({ bucket, key: sealedKey })).rejects.toMatchObject({
    code: 'object_metadata_corrupt',
  });
  expect(fake.requests).toStrictEqual([]);
  await expect(fake.store.deleteStaging({ bucket, key: stagingKey })).resolves.toBeUndefined();
  expect(fake.requests).toStrictEqual([`DELETE ${stagingKey}`]);
});
