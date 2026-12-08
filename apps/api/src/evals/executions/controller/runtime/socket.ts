import { chmod, chown } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { dispatchRuntimeRequest } from './requests.ts';
import type { RuntimeSession, RuntimeSocket } from './session.ts';

/** Serve runtime requests from one client over a bounded, line-framed Unix socket. */
export const listenRuntimeSocket = async (
  session: RuntimeSession,
  socketPath: string,
): Promise<RuntimeSocket> => {
  let connected = false;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    if (connected) {
      socket.destroy();
      return;
    }
    connected = true;
    sockets.add(socket);
    socket.on('error', session.abort);
    socket.once('close', () => sockets.delete(socket));
    let receivedBytes = 0;
    socket.on('data', (data: Buffer) => {
      receivedBytes += data.byteLength;
      if (receivedBytes > 65536) {
        session.fail(new Error('Runtime placement input exceeded its allowance.'));
        socket.destroy();
      }
    });
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    lines.on('line', (line) => {
      void dispatchRuntimeRequest(session, line).then(
        (reply) => {
          socket.write(JSON.stringify(reply) + '\n');
        },
        () => socket.destroy(),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o660);
  await chown(socketPath, 0, 2000);
  return { server, sockets };
};
