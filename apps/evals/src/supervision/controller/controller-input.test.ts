import { expect, test, vi } from 'vitest';
import type { z } from 'zod';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import { unorderedRecordSchema } from './controller-input.fixture.schema.ts';
import { readControllerFile, sealControllerFile } from './files.ts';

const storage = vi.hoisted(() => ({ bytes: Buffer.alloc(0) }));
vi.mock('../journal.ts', () => ({
  durableDirectory: vi.fn(),
}));
vi.mock('../capture/files.ts', () => ({
  anchored: () => ({
    fd: 1,
    stat: () => ({ uid: process.getuid?.(), mode: 0o700 }),
    sync: vi.fn(),
    close: vi.fn(),
  }),
}));
vi.mock('node:fs/promises', () => ({
  open: () =>
    Promise.resolve({
      writeFile: (bytes: Buffer) => {
        storage.bytes = Buffer.from(bytes);
      },
      chmod: vi.fn(),
      sync: vi.fn(),
      close: vi.fn(),
      stat: () => ({
        isFile: () => true,
        uid: process.getuid?.(),
        mode: 0o400,
        size: storage.bytes.length,
        mtimeMs: 1,
        ctimeMs: 1,
      }),
      read: (buffer: Buffer, offset: number, length: number, position: number) => ({
        bytesRead: storage.bytes.copy(buffer, offset, position, position + length),
      }),
    }),
}));

test('sealed launch input and recovered input have identical bytes for unordered records', async () => {
  const schema = unorderedRecordSchema;
  const nonce = 'a'.repeat(43);
  const input = { MODEL_NONCE: nonce, DEEPSEEK_API_KEY: nonce };
  const sealed = await sealControllerFile('/private/grade.json', schema, input);
  const recovered = await readControllerFile('/private/grade.json', schema);
  const payload = (value: z.infer<typeof schema>) => JSON.stringify(toJsonValue(value));
  expect({
    launch: payload(sealed.value),
    recovery: payload(recovered.value),
    payloadHashMatches:
      sha256(Buffer.from(payload(sealed.value))) === sha256(Buffer.from(payload(recovered.value))),
    sealedHash: sealed.sha256,
    recoveredHash: recovered.sha256,
  }).toStrictEqual({
    launch: `{"DEEPSEEK_API_KEY":"${nonce}","MODEL_NONCE":"${nonce}"}`,
    recovery: `{"DEEPSEEK_API_KEY":"${nonce}","MODEL_NONCE":"${nonce}"}`,
    payloadHashMatches: true,
    sealedHash: canonicalJson(toJsonValue(input)).hash,
    recoveredHash: canonicalJson(toJsonValue(input)).hash,
  });
});
