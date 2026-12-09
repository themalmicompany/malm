import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { expect } from 'vitest';
import { parseJson } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';

export const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');

/** An in-memory content-addressed store holding the given files under retained/objects. */
export const storeOf = (files: Map<string, Buffer>): ObjectStore => {
  const objects = new Map(
    [...files.values()].map((file) => [`retained/objects/${sha(file)}`, file]),
  );
  const body = (key: string) => {
    const file = objects.get(key);
    expect.assert(file, `missing ${key}`);
    return file;
  };
  const unused = () => {
    throw new Error('unused');
  };
  return {
    writeStaging: unused,
    seal: unused,
    deleteStaging: unused,
    putJson: unused,
    close: unused,
    verify: (input) => {
      body(input.key);
      return Promise.resolve(input);
    },
    readJson: (reference, schema) =>
      Promise.resolve(schema.parse(parseJson(body(reference.key).toString('utf8')))),
    readVerified: (input) => Promise.resolve(Readable.from([body(input.key)])),
  };
};
