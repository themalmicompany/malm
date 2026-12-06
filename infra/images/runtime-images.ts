import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { resolve } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { createGzip } from 'node:zlib';
import { parseJson } from '@malm/contracts';
import {
  inspectedRuntimeImageSchema,
  runtimeImageSchema,
} from '../../packages/eval-contracts/src/platform/runtime/images.schema.ts';

const execute = promisify(execFile);
const platform = () => `linux/${process.arch === 'arm64' ? 'arm64' : 'amd64'}`;

/** Export only a pinned image, bounding compressed and expanded bytes before publication. */
export const exportImage = async (reference: string, path: string) => {
  const inspected = inspectedRuntimeImageSchema.parse(
    parseJson(
      (await execute('docker', ['image', 'inspect', reference], { maxBuffer: 1024 ** 2 })).stdout,
    ),
  )[0];
  if (!inspected || `${inspected.Os}/${inspected.Architecture}` !== platform()) {
    throw new Error('Runtime image does not match the build architecture.');
  }
  const child = spawn('docker', ['image', 'save', '--platform', platform(), reference], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const signal = AbortSignal.timeout(600000);
  let compressed = 0;
  let expanded = 0;
  const hash = createHash('sha256');
  const exited = new Promise<void>((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) {
        resolveExit();
      } else {
        reject(new Error('Runtime image export failed.'));
      }
    });
  });
  try {
    await Promise.all([
      exited,
      pipeline(
        child.stdout,
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            expanded += chunk.length;
            callback(
              expanded > 16 * 1024 ** 3
                ? new Error('Runtime archive expansion allowance exceeded.')
                : null,
              chunk,
            );
          },
        }),
        createGzip(),
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            compressed += chunk.length;
            hash.update(chunk);
            callback(
              compressed > 4 * 1024 ** 3
                ? new Error('Runtime archive size allowance exceeded.')
                : null,
              chunk,
            );
          },
        }),
        createWriteStream(path, { flags: 'wx', mode: 0o600 }),
        { signal },
      ),
    ]);
  } catch (error) {
    child.kill('SIGKILL');
    await exited.catch(() => {});
    throw error;
  }
  // Classic Docker reports the config ID; containerd loads the archived manifest ID.
  const identity = await execute(
    'python3',
    [resolve('infra/images/runtime_images.py'), 'inspect-archive', path, platform()],
    { timeout: 120000, maxBuffer: 16384 },
  );
  return {
    image_id: runtimeImageSchema.shape.image_id.parse(parseJson(identity.stdout)),
    image_bytes: inspected.Size,
    unpacked_bytes: expanded,
    bytes: compressed,
    sha256: hash.digest('hex'),
  };
};
