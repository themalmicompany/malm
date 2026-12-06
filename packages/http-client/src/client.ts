import axios from 'axios';
import { Agent } from 'node:https';
import type { Readable } from 'node:stream';

/** One origin per client; no redirects, ambient proxies, credential defaults or implicit retries. */
export const createHttpClient = (
  origin: string,
  ca?: string,
  destination?: { address: string; family: number },
) => {
  const base = new URL(origin);
  if (
    base.origin !== origin ||
    base.username ||
    base.password ||
    !['https:', 'http:'].includes(base.protocol)
  ) {
    throw new Error('HTTP client requires an explicit origin.');
  }
  const client = axios.create({
    adapter: 'http',
    proxy: false,
    maxRedirects: 0,
    decompress: false,
    responseType: 'stream',
    transformResponse: [(body: Readable) => body],
    validateStatus: () => true,
    ...(ca || destination
      ? {
          httpsAgent: new Agent({
            ...(ca ? { ca } : {}),
            ...(destination
              ? {
                  family: destination.family,
                  lookup: (_host, _options, callback) => {
                    callback(null, destination.address, destination.family);
                  },
                }
              : {}),
            rejectUnauthorized: true,
            minVersion: 'TLSv1.2',
            keepAlive: false,
          }),
        }
      : {}),
  });
  return async (
    path: string,
    options: {
      method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
      headers?: Record<string, string | number>;
      body?: string | Buffer | Readable;
      maxRequestBytes?: number;
      timeoutMs?: number | null;
      signal?: AbortSignal;
    } = {},
  ) => {
    const url = new URL(path, origin);
    if (
      !path.startsWith('/') ||
      url.origin !== origin ||
      url.username ||
      url.password ||
      url.hash
    ) {
      throw new Error('HTTP request must stay within its configured origin.');
    }
    const signal = AbortSignal.any([
      ...(options.timeoutMs === null ? [] : [AbortSignal.timeout(options.timeoutMs ?? 10000)]),
      ...(options.signal ? [options.signal] : []),
    ]);
    const response = await client.request<Readable>({
      url: url.href,
      method: options.method ?? 'GET',
      headers: {
        'accept-encoding': 'identity',
        // Axios otherwise labels empty POST/PUT requests as form submissions.
        ...(options.body === undefined ? { 'Content-Type': false } : {}),
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { data: options.body }),
      maxBodyLength: options.maxRequestBytes ?? 1024 ** 2,
      signal,
    });
    const body = response.data;
    const abort = () =>
      body.destroy(
        signal.reason instanceof Error ? signal.reason : new Error('HTTP response cancelled.'),
      );
    signal.addEventListener('abort', abort, { once: true });
    body.once('close', () => {
      signal.removeEventListener('abort', abort);
    });
    body.on('error', () => {});
    if (signal.aborted) {
      abort();
    }
    return { status: response.status, headers: response.headers, body };
  };
};

/** Bound buffered responses independently of Content-Length and always close their stream. */
export const readHttpBody = async (body: Readable, maxBytes: number): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of body) {
      if (!(chunk instanceof Uint8Array)) {
        throw new Error('HTTP response is not bytes.');
      }
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        throw new RangeError('HTTP response exceeds its byte limit.');
      }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  } finally {
    body.destroy();
  }
};
