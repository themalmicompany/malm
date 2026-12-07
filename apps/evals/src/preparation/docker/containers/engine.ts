import { request } from 'node:http';
import { parseJson } from '@malm/contracts';
import type { JsonValue } from '@malm/contracts';
import type { z } from 'zod';
import { OwnedContainerError, containerEngineVersionSchema } from './containers.schema.ts';

export const dockerEnvironment = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/var/lib/malm',
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
};
const rawEngineJson = async <T extends z.ZodType>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body: JsonValue | null,
  result: T,
  expectedStatus = 200,
  timeout = 5000,
): Promise<z.infer<T>> => {
  if ((!path.startsWith('/v1.56/') && path !== '/version') || path.includes('\0')) {
    throw new OwnedContainerError('OWNED_CONTAINER_INVALID');
  }
  const payload = body === null ? null : Buffer.from(JSON.stringify(body));
  if (payload && payload.length > 1024 ** 2) {
    throw new OwnedContainerError('OWNED_CONTAINER_INVALID');
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (status: number | null, uncertain: boolean) => {
      if (!settled) {
        settled = true;
        clearTimeout(deadline);
        reject(
          new OwnedContainerError(
            uncertain ? 'OWNED_CONTAINER_UNCERTAIN' : 'OWNED_CONTAINER_ENGINE',
            status,
            uncertain,
          ),
        );
      }
    };
    const connection = request(
      {
        socketPath: '/var/run/docker.sock',
        agent: false,
        path,
        method,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': payload.length }
          : {},
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status !== expectedStatus) {
          response.resume();
          fail(status, method !== 'GET' && status >= 500);
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 2 * 1024 ** 2) {
            response.destroy();
            fail(status, method !== 'GET');
          } else {
            chunks.push(chunk);
          }
        });
        response.on('error', () => {
          fail(status, method !== 'GET');
        });
        response.on('aborted', () => {
          fail(status, method !== 'GET');
        });
        response.on('end', () => {
          if (settled) {
            return;
          }
          try {
            const value = result.parse(
              bytes ? parseJson(Buffer.concat(chunks).toString('utf8')) : null,
            );
            settled = true;
            clearTimeout(deadline);
            resolve(value);
          } catch {
            fail(status, method !== 'GET');
          }
        });
      },
    );
    const deadline = setTimeout(() => {
      fail(null, method !== 'GET');
      connection.destroy();
    }, timeout);
    connection.once('error', () => {
      fail(null, method !== 'GET');
    });
    connection.end(payload);
  });
};
export const assertSupportedEngine = async () =>
  rawEngineJson('GET', '/version', null, containerEngineVersionSchema);
export const engineJson = async <T extends z.ZodType>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body: JsonValue | null,
  result: T,
  expectedStatus = 200,
  timeout = 5000,
): Promise<z.infer<T>> => {
  if (method !== 'GET') {
    await assertSupportedEngine();
  }
  return rawEngineJson(method, path, body, result, expectedStatus, timeout);
};
