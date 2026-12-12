import { expect, test } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { providerDockerfile } from './dockerfile.ts';
import { recipeFor } from '../docker/build/recipe.ts';
import { npmPluginRecipe } from '../docker/build/plugin-recipe.ts';
import type { Recipe } from '../docker/build/recipe.ts';

const baseReference = `ghcr.io/example/malm-runtime@sha256:${'a'.repeat(64)}`;

/** The recorder script the builder stages beside every recording candidate. */
const recorder = { path: 'cli-recorder.mjs', sha256: 'b'.repeat(64) };

const cliRecipe = () =>
  recipeFor({
    source: { kind: 'npm', package: 'acme-cli', version: '1.4.2' },
    command: 'acme',
    context: '/tmp/provider-context',
    recorderSha256: recorder.sha256,
  });

const pluginRecipe = () =>
  npmPluginRecipe({ kind: 'npm', package: 'acme-plugin', version: '0.3.1' }, 'claude');

test('a CLI candidate builds from the published runtime image and the same install recipe', async () => {
  const result = providerDockerfile({
    baseReference,
    recipe: await cliRecipe(),
    recorded: ['acme'],
    stdio: false,
    contextFiles: [recorder],
  });

  // The published runtime image is the base stage, so the provider needs no builder-local layout.
  expect(result.dockerfile.startsWith(`FROM ${baseReference} AS malm-base\n`)).toBe(true);
  expect(result.dockerfile).toContain('FROM malm-base AS malm-tools');
  // The candidate install and the CLI recorder are the ones the isolated builder installs.
  expect(result.dockerfile).toContain('npm install --global --foreground-scripts');
  expect(result.dockerfile).toContain('COPY cli-recorder.mjs /opt/malm-cli-recorder.mjs');
  expect(result.dockerfile).toContain('.malm-real-acme');
  // The proof and behaviour stages read a builder-local candidate layout, so they stay out.
  expect(result.dockerfile).not.toContain('FROM malm-tools AS malm-probes');
  expect(result.dockerfile).not.toContain('malm-behaviour');
  // The record covers the bytes the build reads beside the Dockerfile.
  expect(result.context).toStrictEqual({ files: [recorder] });
  expect(result.context_sha256).toBe(canonicalJson(toJsonValue({ files: [recorder] })).hash);
});

test('the same inputs always produce the same Dockerfile and context hash', async () => {
  const input = {
    baseReference,
    recipe: await cliRecipe(),
    recorded: ['acme'],
    stdio: false,
    contextFiles: [recorder],
  };

  expect(
    providerDockerfile({
      ...input,
      recipe: await cliRecipe(),
    }),
  ).toStrictEqual(providerDockerfile(input));
});

test('a plugin candidate installs its plugin files and records its declared commands', () => {
  const result = providerDockerfile({
    baseReference,
    recipe: pluginRecipe(),
    recorded: ['plugin-command'],
    stdio: false,
    contextFiles: [recorder],
  });

  expect(result.dockerfile.startsWith(`FROM ${baseReference} AS malm-base\n`)).toBe(true);
  expect(result.dockerfile).toContain('mkdir -p /opt/malm/plugin');
  expect(result.dockerfile).toContain('npm link --ignore-scripts');
  expect(result.dockerfile).toContain('.malm-real-plugin-command');
});

test('a change in the base image, the interface, the commands or the staged bytes changes the hash', async () => {
  const base = {
    baseReference,
    recipe: await cliRecipe(),
    recorded: ['acme'],
    stdio: false,
    contextFiles: [recorder],
  };
  const variants = [
    base,
    { ...base, recipe: pluginRecipe() },
    { ...base, baseReference: `ghcr.io/example/malm-runtime@sha256:${'c'.repeat(64)}` },
    { ...base, recorded: ['acme', 'acme-admin'] },
    // A stdio MCP server keeps its executable, so no recorder is installed.
    { ...base, stdio: true, contextFiles: [] },
  ];
  const hashes = variants.map((input) => providerDockerfile(input).sha256);
  const contexts = [
    providerDockerfile(base),
    providerDockerfile({ ...base, contextFiles: [{ ...recorder, sha256: 'd'.repeat(64) }] }),
  ].map((result) => result.context_sha256);

  expect(new Set(hashes).size).toBe(hashes.length);
  expect(new Set(contexts).size).toBe(2);
});

test('a Git candidate pins its named context and hashes it with the staged files', () => {
  const snapshot = { path: 'snapshot-public-git.mjs', sha256: 'c'.repeat(64) };
  const sourceRecipe = [
    'FROM malm-base AS selected-project',
    'USER root',
    'COPY snapshot-public-git.mjs /snapshot-public-git.mjs',
  ].join('\n');
  const git = { url: 'https://example.com/acme.git', revision: 'f'.repeat(40) };
  const result = providerDockerfile({
    baseReference,
    recipe: { sourceRecipe, git },
    recorded: [],
    stdio: true,
    contextFiles: [snapshot],
  });
  const withoutGit = providerDockerfile({
    baseReference,
    recipe: { sourceRecipe },
    recorded: [],
    stdio: true,
    contextFiles: [snapshot],
  });

  expect(result.context).toStrictEqual({ files: [snapshot], git: { name: 'malm-git', ...git } });
  expect(withoutGit.context_sha256).not.toBe(result.context_sha256);
});

test('a folder copy is staged as one snapshot digest, never as loose files', () => {
  const folder = { path: 'plugin-folder/files/', sha256: 'd'.repeat(64) };
  const input = {
    baseReference,
    recipe: {
      sourceRecipe: ['FROM malm-base AS installed', 'COPY plugin-folder/files/ /selected/'].join(
        '\n',
      ),
    } satisfies Recipe,
    recorded: [],
    stdio: true,
  };

  expect(providerDockerfile({ ...input, contextFiles: [folder] }).context).toStrictEqual({
    files: [folder],
  });
  expect(() =>
    providerDockerfile({
      ...input,
      contextFiles: [{ path: 'plugin-folder/files/plugin.json', sha256: 'e'.repeat(64) }],
    }),
  ).toThrow('The provider build context is missing plugin-folder/files/.');
});

test('a stdio MCP candidate keeps its executable and installs no recorder', async () => {
  const result = providerDockerfile({
    baseReference,
    recipe: await cliRecipe(),
    recorded: ['acme'],
    stdio: true,
    contextFiles: [],
  });

  expect(result.dockerfile).not.toContain('COPY cli-recorder.mjs');
  expect(result.dockerfile).not.toContain('.malm-real-acme');
});

test('a Dockerfile the staged context cannot satisfy is refused', async () => {
  const recipe = await cliRecipe();
  const input = {
    baseReference,
    recipe,
    recorded: ['acme'],
    stdio: false,
    contextFiles: [recorder],
  };

  expect(() => providerDockerfile({ ...input, contextFiles: [] })).toThrow(
    'The provider build context is missing cli-recorder.mjs.',
  );
  expect(() =>
    providerDockerfile({
      ...input,
      contextFiles: [...input.contextFiles, { path: 'extra', sha256: 'e'.repeat(64) }],
    }),
  ).toThrow('The provider build context stages extra, which the Dockerfile never reads.');
});

test('a base image that is not a published image pinned by digest is refused', async () => {
  const recipe = await cliRecipe();
  const input = {
    baseReference: 'malm-eval-runtime:latest',
    recipe,
    recorded: ['acme'],
    stdio: false,
    contextFiles: [recorder],
  };

  expect(() => providerDockerfile(input)).toThrow(
    'A provider build starts from a published runtime image pinned by digest.',
  );
  expect(() =>
    providerDockerfile({ ...input, baseReference: `${baseReference}\nRUN whoami` }),
  ).toThrow('A provider build starts from a published runtime image pinned by digest.');
});

test('a recorded command that is not a single executable is refused', () => {
  expect(() =>
    providerDockerfile({
      baseReference,
      recipe: pluginRecipe(),
      recorded: ['acme; rm -rf /'],
      stdio: false,
      contextFiles: [recorder],
    }),
  ).toThrow();
});
