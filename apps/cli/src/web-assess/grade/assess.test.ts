import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { expect, test, onTestFinished } from 'vitest';

import { assessWeb } from './index.ts';

function respond(
  response: ServerResponse,
  status: number,
  body: string,
  contentType: string,
): void {
  response.writeHead(status, { 'content-type': contentType });
  response.end(body);
}

function requestHeaders(request: IncomingMessage): Record<string, string | undefined> {
  return {
    accept: request.headers['accept'],
    'user-agent': request.headers['user-agent'],
  };
}

test('assesses published agent resources through direct HTTP observations', async () => {
  const requests: Array<{ path: string; headers: Record<string, string | undefined> }> = [];
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    requests.push({ path, headers: requestHeaders(request) });
    if (path === '/start') {
      response.writeHead(302, { location: '/home' });
      response.end();
      return;
    }
    if (path === '/home') {
      if (request.headers['accept'] === 'text/markdown') {
        respond(response, 200, '# Example', 'text/markdown');
        return;
      }
      if (request.headers['user-agent'] === 'GPTBot') {
        respond(response, 200, '# Example', 'text/markdown');
        return;
      }
      response.setHeader('link', '</header-mcp>; rel="mcp"');
      respond(
        response,
        200,
        '<html><head><title>Example</title><meta name="description" content="Example site"><link rel="stylesheet" href="/not-an-agent-resource.css"><link rel="ard" href="/ard.json"><link rel="alternate" type="text/markdown" href="/guide.md"><link rel="service-desc" href="/openapi.json"></head><body>Example</body></html>',
        'text/html',
      );
      return;
    }
    if (path === '/header-mcp') {
      respond(response, 200, '{}', 'application/json');
      return;
    }
    if (path === '/robots.txt') {
      respond(response, 200, 'User-agent: GPTBot\nAllow: /\n', 'text/plain');
      return;
    }
    if (path === '/ard.json' || path === '/.well-known/ard.json') {
      respond(response, 200, '{"entries":[]}', 'application/json');
      return;
    }
    if (path === '/llms.txt') {
      respond(response, 200, '# Example\n\n[Guide](/guide.md)', 'text/markdown');
      return;
    }
    if (path === '/guide.md' || path === '/pricing.md' || path === '/auth.md') {
      respond(response, 200, '# Example', 'text/markdown');
      return;
    }
    if (path === '/openapi.json' || path === '/.well-known/api-catalog') {
      respond(response, 200, '{}', 'application/json');
      return;
    }
    if (path === '/.well-known/mcp' || path === '/.well-known/agent-card.json') {
      respond(response, 200, '{}', 'application/json');
      return;
    }
    respond(response, 404, 'Not found', 'text/plain');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new TypeError('Test server address is unavailable');
  }
  const origin = `http://127.0.0.1:${String(address.port)}`;

  const report = await assessWeb(`${origin}/start`);
  const secondReport = await assessWeb(`${origin}/start`);

  expect(report.scope).toStrictEqual({
    source: 'local-http',
    cache: 'none',
    rendering: 'http-response-only',
    crawling: 'none',
  });
  expect(report.target).toStrictEqual({
    requested_url: `${origin}/start`,
    final_url: `${origin}/home`,
    origin,
  });
  expect(
    report.categories.map((category) => ({
      id: category.id,
      outcomes: category.checks.map((check) => [check.id, check.outcome]),
    })),
  ).toStrictEqual([
    {
      id: 'discoverability',
      outcomes: [
        ['robots-policy', 'pass'],
        ['ard-manifest', 'pass'],
        ['agent-guide', 'pass'],
        ['modular-agent-guide', 'pass'],
        ['pricing-documentation', 'pass'],
        ['authentication-documentation', 'pass'],
        ['openapi-specification', 'pass'],
        ['api-catalog', 'pass'],
        ['mcp-discovery', 'pass'],
        ['a2a-discovery', 'pass'],
      ],
    },
    {
      id: 'usability',
      outcomes: [
        ['page-response', 'pass'],
        ['page-title', 'pass'],
        ['page-description', 'pass'],
        ['declared-resource-retrieval', 'pass'],
        ['markdown-content-negotiation', 'pass'],
        ['bot-markdown-delivery', 'pass'],
      ],
    },
  ]);
  expect(report.summary).toStrictEqual({ pass: 16, fail: 0, advisory: 0, 'not-measured': 0 });
  expect(secondReport.summary).toStrictEqual(report.summary);
  expect(
    report.categories
      .find((category) => category.id === 'discoverability')
      ?.checks.find((check) => check.id === 'mcp-discovery')?.evidence,
  ).toStrictEqual([
    {
      kind: 'http-response',
      summary: 'MCP discovery response',
      url: `${origin}/header-mcp`,
      method: 'GET',
      request_headers: [
        { name: 'accept', value: '*/*' },
        { name: 'user-agent', value: 'malm-web-grade' },
      ],
      status: 200,
      content_type: 'application/json',
    },
  ]);
  expect(
    requests.filter((request) => request.path === '/home').map((request) => request.headers),
  ).toStrictEqual([
    { accept: '*/*', 'user-agent': 'malm-web-grade' },
    { accept: 'text/markdown', 'user-agent': 'malm-web-grade' },
    { accept: '*/*', 'user-agent': 'GPTBot' },
    { accept: '*/*', 'user-agent': 'malm-web-grade' },
    { accept: 'text/markdown', 'user-agent': 'malm-web-grade' },
    { accept: '*/*', 'user-agent': 'GPTBot' },
  ]);
});

test('does not follow a declared resource beyond the final origin', async () => {
  let externalRequests = 0;
  const external = createServer((_request, response) => {
    externalRequests += 1;
    respond(response, 200, '{}', 'application/json');
  });
  await new Promise<void>((resolve) => external.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    external.close();
  });
  const externalAddress = external.address();
  if (!externalAddress || typeof externalAddress === 'string') {
    throw new TypeError('External test server address is unavailable');
  }
  const externalUrl = `http://127.0.0.1:${String(externalAddress.port)}/openapi.json`;

  const origin = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (path === '/resource') {
      response.writeHead(302, { location: externalUrl });
      response.end();
      return;
    }
    if (path !== '/') {
      respond(response, 404, 'Not found', 'text/plain');
      return;
    }
    respond(
      response,
      200,
      '<html><head><title>Example</title><meta name="description" content="Example site"><link rel="service-desc" href="/resource"></head></html>',
      'text/html',
    );
  });
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    origin.close();
  });
  const address = origin.address();
  if (!address || typeof address === 'string') {
    throw new TypeError('Origin test server address is unavailable');
  }

  const report = await assessWeb(`http://127.0.0.1:${String(address.port)}/`);

  expect(externalRequests).toStrictEqual(0);
  expect(
    report.categories
      .find((category) => category.id === 'discoverability')
      ?.checks.find((check) => check.id === 'openapi-specification')?.outcome,
  ).toStrictEqual('advisory');
});
