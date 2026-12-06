import { createServer } from 'node:http';

export const startMetricsServer = async (
  metrics: () => string | Promise<string>,
  port: number,
  host = '127.0.0.1',
) => {
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method === 'GET' && request.url === '/metrics') {
        const body = await metrics();
        response.writeHead(200, {
          'content-type': 'text/plain; version=0.0.4',
          'cache-control': 'no-store',
        });
        response.end(body);
      } else {
        response.writeHead(404);
        response.end();
      }
    })().catch(() => {
      if (!response.headersSent) {
        response.writeHead(503);
      }
      response.end();
    });
  });
  server.maxConnections = 16;
  server.headersTimeout = 5000;
  server.requestTimeout = 5000;
  server.setTimeout(5000, (socket) => {
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return {
    address: server.address(),
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        }),
      );
    },
  };
};
