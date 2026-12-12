import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { build } from 'esbuild';
import { supervisorPackageSchema } from './build.schema.ts';
import { buildRuntimeProgram } from './build-runtime-program.ts';
import { evaluationRuntimeNode, runtimeImagesSchema } from '@malm/eval-contracts';

const root = resolve(import.meta.dirname, '../..');
const output = resolve(root, '.local/eval-artifact');
const evaluationRunnerSource = resolve(root, 'apps/evals/src');
const runtime = resolve(output, 'dist/eval-runtime');
const packagePaths = [
  'apps/evals/package.json',
  'packages/contracts/package.json',
  'packages/http-client/package.json',
  'packages/eval-contracts/package.json',
  'packages/os-compat/package.json',
];
const packages = await Promise.all(
  packagePaths.map(async (path) =>
    supervisorPackageSchema.parse(JSON.parse(await readFile(resolve(root, path), 'utf8'))),
  ),
);
const manifest = supervisorPackageSchema.parse(
  JSON.parse(await readFile(resolve(root, 'apps/evals/deployment/package.json'), 'utf8')),
);
const expected = Object.fromEntries(
  packages.flatMap(({ dependencies }) =>
    Object.entries(dependencies).filter(([, version]) => !version.startsWith('workspace:')),
  ),
);
for (const entry of packages) {
  for (const [name, version] of Object.entries(entry.dependencies)) {
    if (!version.startsWith('workspace:')) {
      assert.match(version, /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u);
      assert.deepStrictEqual(expected[name], version, `Conflicting version for ${name}`);
    }
  }
}
assert.deepStrictEqual(
  manifest.dependencies,
  expected,
  'Worker deployment dependencies must match the app and bundled packages.',
);
// Staged bytes are inputs only; workers execute sealed private Linux releases.
console.error('Building the evaluation runtime artifact in .local/eval-artifact.');
// Keep the artifact mount directory itself stable for the isolated Linux machine.
await mkdir(output, { recursive: true });
assert.ok(!(await lstat(output)).isSymbolicLink(), 'Artifact root must not be a symlink.');
for (const entry of await readdir(output)) {
  await rm(resolve(output, entry), { recursive: true, force: true });
}
const entries = Object.entries({
  kubernetes: 'execution/kubernetes/main',
  'harbor-launch': 'execution/kubernetes/harbor-launch-main',
  prepare: 'preparation/main',
  'disk-mount': 'runtime/disk/kernel-main',
  'trial-capture': 'execution/kubernetes/capture',
  'controller-prepare': 'execution/kubernetes/preparation',
  'preparation-builder': 'preparation/docker/build/preparation-builder',
  'controller-report': 'execution/kubernetes/report',
  'controller-grade': 'execution/kubernetes/grading',
  'controller-judge': 'execution/kubernetes/grading',
  'controller-analysis-prepare': 'execution/kubernetes/analysis',
  'controller-analysis': 'execution/kubernetes/analysis',
  'linear-inspector': 'execution/kubernetes/linear-inspector',
}).map(([out, entry]) => ({ in: resolve(root, `apps/evals/src/${entry}.ts`), out }));

await build({
  entryPoints: entries,
  outdir: resolve(output, 'dist'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  packages: 'external',
  alias: {
    '@malm/http-client/public-destination': resolve(
      root,
      'packages/http-client/src/public-destination.ts',
    ),
    '@malm/http-client': resolve(root, 'packages/http-client/src/client.ts'),
    '@malm/contracts': resolve(root, 'packages/contracts/src/index.ts'),
    '@malm/eval-contracts': resolve(root, 'packages/eval-contracts/src/index.ts'),
    '@malm/os-compat': resolve(root, 'packages/os-compat/src/index.ts'),
  },
  define: {
    MALM_EVAL_RUNTIME_URL: JSON.stringify('./eval-runtime/'),
    MALM_SHELL_GRAMMAR: JSON.stringify('./eval-runtime/evidence/tree-sitter-bash.wasm'),
    MALM_KERNEL_DISK_HELPER_URL: JSON.stringify('./disk-mount.js'),
  },
  banner: {
    js: "import { createRequire as nodeRequire } from 'node:module'; const require = nodeRequire(import.meta.url);",
  },
  legalComments: 'none',
});
const runtimeFiles = [
  'execution/debrief/feedback-prompt.md',
  'grading/review/review-skill.md',
  'execution/review/runtime/review.Dockerfile',
  'execution/review/review-adapter.py',
  'execution/review/kubernetes/execute.py',
  'execution/review/backends/opencode_backend.py',
  'execution/review/runtime/model-proxy.py',
  'execution/admission/file-lock.py',
  'execution/harbor/harbor-agents.py',
  'execution/harbor/harbor-assignment.py',
  'execution/harbor/harbor-launcher.py',
  'execution/harbor/harbor-kubernetes-environment.py',
  'execution/harbor/harbor-e2b-environment.py',
  'execution/harbor/harbor-model-gateway.py',
  'execution/kubernetes/kubernetes-control.py',
  'execution/kubernetes/reviewer-capture.py',
  'execution/harbor/handoff/harbor-task-handoff.py',
  'preparation/runtime/runtime-base.Dockerfile',
  'preparation/runtime/agents.Dockerfile',
  'preparation/docker/build/export_image.py',
  'preparation/docker/build/oci_archive.py',
  'preparation/docker/build/stage_base.py',
  'preparation/docker/build/rootless-seccomp.json',
  'preparation/sources/native-executable/native-executable.Dockerfile',
  'preparation/sources/native-executable/native-cli.Dockerfile',
  'preparation/sources/npm/npm-archive.Dockerfile',
  'preparation/sources/python-package.Dockerfile',
  'preparation/interfaces/mcp-readiness/Dockerfile',
  'preparation/interfaces/mcp-readiness/package.json',
  'results/html/logo.svg',
  'results/html/report.css',
  'results/html/report-print.css',
  'results/html/template.html',
];
for (const name of await readdir(resolve(evaluationRunnerSource, 'results/html/logos'))) {
  if (name.endsWith('.svg') || name === 'ATTRIBUTION.md') {
    runtimeFiles.push(`results/html/logos/${name}`);
  }
}
for (const file of runtimeFiles) {
  await mkdir(dirname(resolve(runtime, file)), { recursive: true });
  await copyFile(resolve(evaluationRunnerSource, file), resolve(runtime, file));
}
if (process.env['MALM_RUNTIME_IMAGES_PATH']) {
  const catalog = runtimeImagesSchema.parse(
    JSON.parse(await readFile(process.env['MALM_RUNTIME_IMAGES_PATH'], 'utf8')),
  );
  const name = 'preparation/runtime/runtime-images.json';
  await writeFile(resolve(runtime, name), JSON.stringify(catalog));
  runtimeFiles.push(name);
}
for (const file of [
  'evidence/cli-recorder/cli-recorder',
  'agents/codex/mcp-readiness',
  'execution/connections/files',
  'execution/proxies/http-mcp-forwarder',
  'execution/proxies/mcp-forwarder',
  'preparation/interfaces/mcp-readiness/inspect-http',
  'preparation/interfaces/mcp-readiness/inspect-stdio',
  'preparation/projects/snapshot-public-git',
]) {
  await buildRuntimeProgram(evaluationRunnerSource, runtime, file);
}
await build({
  entryPoints: [resolve(evaluationRunnerSource, 'results/html/report.ts')],
  outfile: resolve(runtime, 'results/html/report.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  legalComments: 'none',
});
await build({
  entryPoints: [resolve(evaluationRunnerSource, 'results/html/report-app/report-views.ts')],
  outfile: resolve(runtime, 'results/html/report-app/report-views.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  legalComments: 'none',
});
await mkdir(resolve(runtime, 'evidence'), { recursive: true });
for (const [source, name] of [
  ['tree-sitter-bash.wasm', 'tree-sitter-bash.wasm'],
  ['LICENSE', 'tree-sitter-bash.LICENSE'],
]) {
  assert.ok(source && name);
  await copyFile(
    resolve(root, 'apps/evals/node_modules/tree-sitter-bash', source),
    resolve(runtime, 'evidence', name),
  );
}
for (const file of ['package.json', 'package-lock.json']) {
  await copyFile(resolve(root, `apps/evals/deployment/${file}`), resolve(output, file));
}
// The compute image's builder stage compiles and tests the static run helper
// from its own sources; the compute build context is this artifact only.
await cp(
  resolve(evaluationRunnerSource, 'preparation/docker/pods/helper'),
  resolve(output, 'helper'),
  { recursive: true },
);
const files = await readdir(output, { recursive: true, withFileTypes: true });
const inventory = Object.fromEntries(
  await Promise.all(
    files
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = resolve(entry.parentPath, entry.name);
        const bytes = await readFile(path);
        return [
          relative(output, path),
          { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length },
        ] as const;
      }),
  ),
);
const manifestText = `${JSON.stringify(
  {
    // The image's Node, not the build machine's: esbuild targets node22.
    node: evaluationRuntimeNode,
    controller_stdio: true,
    analysis_sources: ['finalized', 'ready'],
    packages: packages.map(({ name, version }) => ({ name, version })),
    dependencies: manifest.dependencies,
    entries: entries.map(({ out }) => `dist/${out}.js`),
    runtime_files: runtimeFiles,
    files: inventory,
  },
  null,
  2,
)}\n`;
const artifactHash = createHash('sha256').update(manifestText).digest('hex');
await writeFile(resolve(output, 'build-manifest.json'), manifestText);
await writeFile(resolve(output, 'build-manifest.sha256'), `${artifactHash}\n`);
console.log(
  JSON.stringify({
    artifact: '.local/eval-artifact',
    artifact_sha256: artifactHash,
    dependencies: Object.keys(expected).length,
    files: Object.keys(inventory).length,
  }),
);
