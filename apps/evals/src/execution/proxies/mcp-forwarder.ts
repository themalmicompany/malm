import { createServer } from 'node:http';
import { forwardHttpMcp } from './http-mcp-forwarder.ts';

const route = JSON.parse(process.env['MALM_MCP_ROUTE'] ?? 'null');
if (!route) {
  throw new Error('No MCP route configured.');
}

createServer((request, response) => {
  if (new URL(request.url ?? '/', 'http://localhost').pathname !== '/mcp') {
    response.writeHead(404).end();
    return;
  }
  void forwardHttpMcp(route, request, response).catch(() => {
    if (!response.headersSent) {
      response.writeHead(502);
    }
    response.end();
  });
}).listen(8788, '127.0.0.1');
