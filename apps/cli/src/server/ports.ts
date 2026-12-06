import { createServer } from 'node:net';
import { errorCode } from '@malm/os-compat';

/** True when something on this machine already listens on the loopback port. */
export const isLoopbackPortInUse = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once('error', (error: Error) => {
      resolve(errorCode(error) === 'EADDRINUSE');
    });
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      server.close(() => {
        resolve(false);
      });
    });
  });
