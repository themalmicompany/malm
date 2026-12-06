import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Forward only to the configured endpoint; callers cannot choose a credential destination. */
export const forwardHttpMcp = async (route, request, response) => {
  if (!['GET', 'POST', 'DELETE'].includes(request.method)) {
    response.writeHead(405, { allow: 'GET, POST, DELETE' }).end();
    return;
  }
  const credential = process.env[route.key_env];
  if (!credential) {
    return response.writeHead(500).end();
  }
  const headers = new Headers();
  for (const name of [
    'accept',
    'content-type',
    'mcp-session-id',
    'mcp-protocol-version',
    'last-event-id',
  ]) {
    const value = request.headers[name];
    if (typeof value === 'string') {
      headers.set(name, value);
    }
  }
  headers.set(route.header, `${route.prefix ?? ''}${credential}`);
  const controller = new AbortController();
  const abort = () => controller.abort();
  request.once('aborted', abort);
  response.once('close', abort);
  try {
    const upstream = await fetch(route.url, {
      method: request.method,
      headers,
      ...(request.method === 'POST' ? { body: request, duplex: 'half' } : {}),
      redirect: 'error',
      signal: controller.signal,
    });
    const responseHeaders = new Headers();
    for (const name of [
      'content-type',
      'mcp-session-id',
      'mcp-protocol-version',
      'www-authenticate',
      'retry-after',
      'allow',
      'cache-control',
    ]) {
      const value = upstream.headers.get(name);
      if (value !== null) {
        responseHeaders.set(name, value);
      }
    }
    response.writeHead(upstream.status, Object.fromEntries(responseHeaders));
    if (upstream.body) {
      await pipeline(Readable.fromWeb(upstream.body), response);
    } else {
      response.end();
    }
  } finally {
    request.off('aborted', abort);
    response.off('close', abort);
  }
};
