import { request } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { assertExecutableUrl } from './destination.ts';
import type { resolveExecutableDestination } from './destination.ts';

export const MAX_EXECUTABLE_BYTES = 128 * 1024 ** 2;
export const requestExecutable = async (
  url: URL,
  destination: Awaited<ReturnType<typeof resolveExecutableDestination>>,
  signal: AbortSignal,
) => {
  assertExecutableUrl(url);
  signal.throwIfAborted();
  const connection = request(url, {
    method: 'GET',
    agent: false,
    family: destination.family,
    lookup: (_hostname, _options, callback) => {
      callback(null, destination.address, destination.family);
    },
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    signal,
    headers: { accept: 'application/octet-stream', 'accept-encoding': 'identity' },
  });
  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      connection.once('response', resolve);
      connection.once('error', reject);
      connection.end();
    });
    try {
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers.location;
        if (!location) {
          throw new Error('Executable redirect destination is missing.');
        }
        return { location, bytes: null };
      }
      if (
        status < 200 ||
        status >= 300 ||
        (response.headers['content-encoding'] &&
          response.headers['content-encoding'] !== 'identity')
      ) {
        throw new Error('Executable response is not permitted.');
      }
      const length = response.headers['content-length'];
      if (
        length !== undefined &&
        (!/^\d+$/u.test(length) ||
          !Number.isSafeInteger(Number(length)) ||
          Number(length) > MAX_EXECUTABLE_BYTES)
      ) {
        throw new Error('Executable exceeds its byte limit.');
      }
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of response) {
        if (!(chunk instanceof Uint8Array)) {
          throw new Error('Executable response bytes are invalid.');
        }
        bytes += chunk.byteLength;
        if (bytes > MAX_EXECUTABLE_BYTES) {
          throw new Error('Executable exceeds its byte limit.');
        }
        chunks.push(chunk);
      }
      if (length !== undefined && bytes !== Number(length)) {
        throw new Error('Executable response is incomplete.');
      }
      return { location: null, bytes: Buffer.concat(chunks) };
    } finally {
      response.destroy();
    }
  } finally {
    connection.destroy();
  }
};
