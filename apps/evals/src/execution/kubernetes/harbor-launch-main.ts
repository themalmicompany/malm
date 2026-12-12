import { fileURLToPath } from 'node:url';
import { listenHarborLaunch } from './harbor-launch.ts';

const socketPath = process.argv[2];
if (!socketPath) {
  throw new Error('Harbor launch server requires its socket path.');
}
const launch = await listenHarborLaunch(socketPath, {
  file: process.execPath,
  args: [fileURLToPath(new URL('./kubernetes.js', import.meta.url)), '--compute-stdio'],
});
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    launch.stop();
    process.exit(0);
  });
}
