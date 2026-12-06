import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { artifactManifestSchema, artifactLockSchema } from './build.schema.ts';
import { bundleOptions, controllerEntries } from './esbuild.ts';
import { mkdir, copyFile, cp, rm, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '../..');
const output = resolve(root, '.local/api-artifact');
const controllerOutput = resolve(root, '.local/controller-artifact');
await rm(output, { recursive: true, force: true });
await rm(controllerOutput, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await mkdir(controllerOutput, { recursive: true });
const manifest = artifactManifestSchema.parse(
  JSON.parse(await readFile(resolve(root, 'apps/api/deployment/package.json'), 'utf8')),
);
const application = artifactManifestSchema.parse(
  JSON.parse(await readFile(resolve(root, 'apps/api/package.json'), 'utf8')),
);
const contracts = artifactManifestSchema.parse(
  JSON.parse(await readFile(resolve(root, 'packages/contracts/package.json'), 'utf8')),
);
const sharedRuntime = await Promise.all(
  ['object-storage', 'http-client', 'os-compat'].map(async (name) =>
    artifactManifestSchema.parse(
      JSON.parse(await readFile(resolve(root, `packages/${name}/package.json`), 'utf8')),
    ),
  ),
);
const expected = Object.fromEntries(
  [application, contracts, ...sharedRuntime].flatMap(({ dependencies }) =>
    Object.entries(dependencies).filter(([, version]) => !version.startsWith('workspace:')),
  ),
);
assert.deepStrictEqual(
  manifest.dependencies,
  expected,
  'Deployment dependency manifest must match the application and bundled contracts.',
);
const lock = artifactLockSchema.parse(
  JSON.parse(await readFile(resolve(root, 'apps/api/deployment/package-lock.json'), 'utf8')),
);
assert.deepStrictEqual(
  lock.packages['']?.dependencies,
  manifest.dependencies,
  'Deployment npm lockfile must match its dependency manifest.',
);
assert.deepStrictEqual(
  Object.fromEntries(
    Object.keys(manifest.dependencies).map((name) => [
      name,
      lock.packages[`node_modules/${name}`]?.version,
    ]),
  ),
  manifest.dependencies,
  'Deployment npm lockfile must contain every pinned direct dependency.',
);
const runtimeEntries = [
  'main',
  'auth/lifecycle/main',
  'auth/built-in/admin',
  'evals/publication/runtime/main',
  'database/migrate',
  'operations/readiness',
  'evals/model-gateway/sync-prices',
  'evals/model-gateway/main',
];
const bundle = bundleOptions(root);
await build({
  entryPoints: runtimeEntries.map((name) => resolve(root, `apps/api/src/${name}.ts`)),
  outbase: resolve(root, 'apps/api/src'),
  outdir: resolve(output, 'dist'),
  ...bundle,
});
await build({
  entryPoints: controllerEntries.map((name) => resolve(root, `apps/api/src/${name}.ts`)),
  outbase: resolve(root, 'apps/api/src'),
  outdir: resolve(controllerOutput, 'dist'),
  ...bundle,
});
await cp(resolve(root, 'apps/api/migrations-next'), resolve(output, 'migrations-next'), {
  recursive: true,
});
await copyFile(
  resolve(root, 'apps/api/src/evals/executions/controller/preparation/registry.py'),
  resolve(controllerOutput, 'dist/evals/executions/controller/registry.py'),
);
for (const file of ['package.json', 'package-lock.json']) {
  await copyFile(resolve(root, `apps/api/deployment/${file}`), resolve(output, file));
  await copyFile(resolve(root, `apps/api/deployment/${file}`), resolve(controllerOutput, file));
}
await copyFile(resolve(root, 'apps/api/Dockerfile'), resolve(output, 'Dockerfile'));
console.log(
  JSON.stringify({
    artifact: '.local/api-artifact',
    controller: '.local/controller-artifact',
    dependencies: Object.keys(manifest.dependencies).length,
  }),
);
