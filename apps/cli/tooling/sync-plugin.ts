import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsonObjectSchema, parseJson } from '@malm/contracts';
import { renderEvalSetupSchema } from './eval-setup-schema.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const plugin = join(root, 'plugins/malm');
const skills = join(plugin, 'skills');

const readJson = async (path: string) =>
  jsonObjectSchema.parse(parseJson(await readFile(path, 'utf8')));

// The portable manifest owns plugin metadata; the CLI package owns the version.
const portable = await readJson(join(plugin, 'plugin.json'));
const cli = await readJson(join(root, 'apps/cli/package.json'));
const manifest: Record<string, unknown> = { ...portable, version: cli['version'] };
const identity = {
  name: manifest['name'],
  version: manifest['version'],
  description: manifest['description'],
  author: manifest['author'],
  homepage: manifest['homepage'],
  repository: manifest['repository'],
  license: manifest['license'],
};

const writeManifest = async (path: string, value: Record<string, unknown>) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
};

// The plugin ships the same Skills the CLI installs, plus the schema the CLI build generates.
await rm(skills, { recursive: true, force: true });
await cp(join(root, 'apps/cli/skills'), skills, { recursive: true });
await mkdir(join(skills, 'malm-eval-setup/references'), { recursive: true });
await writeFile(
  join(skills, 'malm-eval-setup/references/eval-config.schema.json'),
  await renderEvalSetupSchema(),
);

await writeManifest(join(plugin, 'plugin.json'), manifest);
await writeManifest(join(plugin, '.claude-plugin/plugin.json'), identity);
const codex = { ...identity, skills: './skills/' };
await writeManifest(join(plugin, '.codex-plugin/plugin.json'), codex);
// The npm package ships the same Claude and Codex manifests beside its own skills directory.
await writeManifest(join(root, 'apps/cli/.claude-plugin/plugin.json'), identity);
await writeManifest(join(root, 'apps/cli/.codex-plugin/plugin.json'), codex);
