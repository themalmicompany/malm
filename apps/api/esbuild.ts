import { resolve } from 'node:path';
import type { BuildOptions } from 'esbuild';

/**
 * esbuild options shared by the API and controller bundles.
 */
export const bundleOptions = (root: string): BuildOptions => ({
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  packages: 'external',
  define: { MALM_CONTROLLER_REGISTRY_HELPER: JSON.stringify('./registry.py') },
  alias: {
    '@malm/os-compat': resolve(root, 'packages/os-compat/src/index.ts'),
    '@malm/http-client/public-destination': resolve(
      root,
      'packages/http-client/src/public-destination.ts',
    ),
    '@malm/http-client': resolve(root, 'packages/http-client/src/client.ts'),
    '@malm/object-storage': resolve(root, 'packages/object-storage/src/objects.ts'),
    '@malm/contracts': resolve(root, 'packages/contracts/src/index.ts'),
    '@malm/eval-contracts': resolve(root, 'packages/eval-contracts/src/index.ts'),
  },
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
});

/** The controller process entries bundled into the controller archive. */
export const controllerEntries = ['evals/executions/controller/main'];
