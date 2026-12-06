import { resolve } from 'node:path';
import { build } from 'esbuild';

export const buildRuntimeProgram = (source: string, destination: string, file: string) =>
  build({
    absWorkingDir: resolve(source, '..'),
    entryPoints: [resolve(source, `${file}.ts`)],
    outfile: resolve(destination, `${file}.mjs`),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['@modelcontextprotocol/sdk/*'],
    legalComments: 'none',
  });
