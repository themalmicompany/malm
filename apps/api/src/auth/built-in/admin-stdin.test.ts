import { Readable } from 'node:stream';
import { expect, test } from 'vitest';
import { readStdinPassword } from './admin.ts';

test('create-admin stops reading an endless stdin and leaves the overlong input to the length check', async () => {
  let read = 0;
  const endless = Readable.from(
    (function* () {
      for (;;) {
        read += 1;
        yield 'x'.repeat(1024);
      }
    })(),
  );
  const password = await readStdinPassword(endless);
  expect(password.length).toBeGreaterThan(128);
  expect(read).toBeLessThan(10);
}, 5_000);
