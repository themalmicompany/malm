import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { cliPackageSchema, cliPublishManifestSchema } from './build.schema.ts';
import { renderEvalSetupSchema } from './tooling/eval-setup-schema.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cliRoot = join(root, 'apps/cli');
export const buildCliArtifact = async (outputDirectory: string) => {
  const output = resolve(outputDirectory);
  const manifest = cliPackageSchema.parse(
    JSON.parse(await readFile(join(root, 'apps/cli/package.json'), 'utf8')),
  );
  await rm(join(output, 'dist'), { recursive: true, force: true });
  if (output !== cliRoot) {
    await rm(join(output, 'skills'), { recursive: true, force: true });
    await cp(join(cliRoot, 'skills'), join(output, 'skills'), { recursive: true });
    for (const directory of ['.claude-plugin', '.codex-plugin']) {
      await cp(join(cliRoot, directory), join(output, directory), { recursive: true });
    }
  }
  await mkdir(join(output, 'skills/malm-eval-setup/references'), { recursive: true });
  await writeFile(
    join(output, 'skills/malm-eval-setup/references/eval-config.schema.json'),
    await renderEvalSetupSchema(),
  );
  // Pull mode installs the chart and AppArmor files from the package, so a release needs no checkout.
  await rm(join(output, 'charts'), { recursive: true, force: true });
  await cp(join(root, 'charts/malm'), join(output, 'charts/malm'), { recursive: true });
  const trials = 'infra/kubernetes/trials';
  await rm(join(output, 'infra'), { recursive: true, force: true });
  await mkdir(join(output, trials), { recursive: true });
  for (const file of [
    'local-k3s-apparmor.Dockerfile',
    'malm-kubernetes-trial-v1',
    'cri-containerd.apparmor.d',
    'malm-buildkit-userns-v1',
  ]) {
    await cp(join(root, trials, file), join(output, trials, file));
  }
  // `malm server up` renders this project from the package, so a release needs no checkout.
  await rm(join(output, 'infra/compose'), { recursive: true, force: true });
  await cp(join(root, 'infra/compose'), join(output, 'infra/compose'), { recursive: true });
  await mkdir(join(output, 'dist'), { recursive: true });
  const result = await build({
    entryPoints: {
      index: join(root, 'apps/cli/src/index.ts'),
      postinstall: join(root, 'apps/cli/src/postinstall.ts'),
    },
    outdir: join(output, 'dist'),
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['@napi-rs/keyring', '@puppeteer/browsers', 'puppeteer-core'],
    banner: {
      js: "import { createRequire as nodeRequire } from 'node:module'; const require = nodeRequire(import.meta.url);",
    },
    define: { MALM_CLI_VERSION: JSON.stringify(manifest.version) },
    metafile: true,
    legalComments: 'none',
  });
  const forbidden = /apps\/evals\/|packages\/(evals|database)\//u;
  const serverInput = Object.keys(result.metafile.inputs).find((path) => forbidden.test(path));
  if (serverInput !== undefined) {
    await rm(join(output, 'dist'), { recursive: true, force: true });
    throw new Error(`CLI artifact bundles server code it must not ship: ${serverInput}`);
  }
  if (output !== cliRoot) {
    await writeFile(join(output, 'metafile.json'), JSON.stringify(result.metafile));
  }
  if (output !== cliRoot) {
    const publishableManifest = cliPublishManifestSchema.parse(
      JSON.parse(await readFile(join(cliRoot, 'package.json'), 'utf8')),
    );
    delete publishableManifest['devDependencies'];
    await writeFile(
      join(output, 'package.json'),
      JSON.stringify(publishableManifest, null, 2) + '\n',
    );
  }
  await chmod(join(output, 'dist/index.js'), 0o755);

  return result.metafile;
};
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outputIndex = process.argv.indexOf('--output');
  await buildCliArtifact(
    outputIndex === -1 ? cliRoot : resolve(process.argv[outputIndex + 1] ?? ''),
  );
}
