import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { errorCode } from '@malm/os-compat';
import { readCheckedOutCommit } from './checked-out-commit.ts';
import { snapshotProject } from './snapshot-project.ts';
import { claudeMarketplaceSchema, pluginVersionSchema } from './snapshot-public-git.schema.ts';

/**
 * Confirm the BuildKit-mounted checkout matches the pinned revision before any
 * file is snapshotted, and refuse submodules. A source that slipped past the
 * pinned context must not present a different tree.
 */
export const verifyPublicGitCheckout = async (
  root: string,
  revision: string,
  directory?: string,
): Promise<string> => {
  if (!/^[a-f0-9]{40}$/u.test(revision)) {
    throw new Error('The Git source revision must be a full commit ID.');
  }
  const commit = await readCheckedOutCommit(join(root, '.git'));
  if (commit !== revision) {
    throw new Error('The Git source checkout does not match the pinned revision.');
  }
  const submodules = await lstat(join(root, '.gitmodules')).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    },
  );
  if (submodules) {
    throw new Error('Git submodules are unsupported. Use a self-contained repository.');
  }
  let project = root;
  for (const part of directory?.split('/').filter(Boolean) ?? []) {
    project = join(project, part);
    if (!(await lstat(project)).isDirectory()) {
      throw new Error('The Git source directory must select an actual directory.');
    }
  }
  return project;
};

/** Read a JSON file whose every path component is a real directory or file, never a link. */
const readCheckedJson = async (root: string, path: string) => {
  let current = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    if ((await lstat(current)).isSymbolicLink()) {
      throw new Error(`Marketplace path ${path} is a symlink. Commit real files instead.`);
    }
  }
  return parseJson(await readFile(current, 'utf8'));
};

/** The folder an entry names, relative to the repository root, confined to the repository. */
const entryFolder = (plugin: string, source: string, pluginRoot: string | undefined) => {
  // A bare name resolves under metadata.pluginRoot; a `./` path is relative to the repository.
  const path = pluginRoot && !source.startsWith('./') ? `${pluginRoot}/${source}` : source;
  const parts = path.split('/').filter((part) => part !== '' && part !== '.');
  if (path.startsWith('/') || /[\\\0]/u.test(path) || parts.includes('..')) {
    throw new Error(
      `Marketplace plugin ${plugin} must be a folder inside the marketplace repository.`,
    );
  }
  return parts;
};

/** Claude Code prefers the plugin manifest's version over the marketplace entry. */
const listedVersion = async (root: string, parts: string[], entryVersion?: string) => {
  const manifest = await readCheckedJson(root, [...parts, '.claude-plugin/plugin.json'].join('/'))
    .then((value) => pluginVersionSchema.parse(value))
    .catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') {
        return pluginVersionSchema.parse({});
      }
      throw error;
    });
  return manifest.version ?? entryVersion;
};

/**
 * Find a plugin in a checked-out Claude Code marketplace and return its folder,
 * relative to the repository root. Only folders inside the pinned repository are
 * accepted: an entry that points elsewhere would load bytes the commit does not pin.
 */
export const resolveClaudeMarketplacePlugin = async (
  root: string,
  plugin: string,
  version: string,
) => {
  const marketplace = claudeMarketplaceSchema.parse(
    await readCheckedJson(root, '.claude-plugin/marketplace.json'),
  );
  const entries = marketplace.plugins.filter((entry) => entry.name === plugin);
  const [entry] = entries;
  if (!entry || entries.length > 1) {
    throw new Error(`The marketplace must list plugin ${plugin} exactly once.`);
  }
  if (typeof entry.source !== 'string') {
    throw new Error(
      `Marketplace plugin ${plugin} loads from outside the marketplace repository. Use source.kind git-repository with that repository's commit, or npm.`,
    );
  }
  const parts = entryFolder(plugin, entry.source, marketplace.metadata?.pluginRoot);
  const listed = await listedVersion(root, parts, entry.version);
  if (listed !== version) {
    throw new Error(
      `Marketplace plugin ${plugin} is version ${listed ?? 'unversioned'} at this commit, not ${version}. Pin the marketplace commit that publishes ${version}.`,
    );
  }
  return parts.join('/');
};

/** Verify the checkout first, so a wrong tree reports the revision, then select the project folder. */
export const selectPublicGitProject = async (
  root: string,
  revision: string,
  selected: { marketplace: boolean; selector: string; version: string },
) => {
  const { marketplace, selector, version } = selected;
  await verifyPublicGitCheckout(root, revision);
  const directory = marketplace
    ? await resolveClaudeMarketplacePlugin(root, selector, version)
    : selector;
  return verifyPublicGitCheckout(root, revision, directory);
};

const [, , mode, revision = '', ...rest] = process.argv;
if (import.meta.main) {
  // `marketplace <revision> <plugin> <version>` or `directory <revision> <directory> [include...]`.
  const [selector = '', ...include] = rest;
  const project = await selectPublicGitProject('/source', revision, {
    marketplace: mode === 'marketplace',
    selector,
    version: include[0] ?? '',
  });
  const { sha256 } = await snapshotProject(
    project,
    mode === 'marketplace' || !include.length ? undefined : include,
    '/selected',
  );
  await writeFile('/project-sha256', sha256 + '\n', { flag: 'wx' });
}
