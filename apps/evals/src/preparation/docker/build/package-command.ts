/**
 * Identity proofs that run in the proof stage (`FROM malm-tools`), reading the
 * candidate as data through its read-only `/c` mount. Neither proof runs the
 * candidate's interpreter or loader, so a hostile tenant cannot forge identity
 * through a preloaded library, a replaced `/bin/sh`, a wheel `*.pth` or
 * `sitecustomize`. Each writes the verified `{name, version}` JSON to its output
 * argument (always `/malm-probes/file-0`).
 *
 * The CLI recorder renames the real command to `.malm-real-<command>` and puts
 * Malm's `cli-recorder.mjs` in its place, so each proof verifies the moved
 * binary at `.malm-real-<command>` and additionally asserts that the wrapped
 * path still hashes to the recorder script Malm ships. A stdio MCP server is not
 * wrapped: an empty `recorderSha256` skips that check and `executable` is the
 * command's own path.
 */

import { pathShadowHelper, readDataHelper, resolveInHelper, withinHelper } from './probe-facts.ts';

/**
 * Check the global command link against the exact registry package's declared
 * binary. Every candidate path is resolved the way the candidate's kernel would
 * (`resolveIn`), and `within` requires the proof-stage `realpathSync` to agree,
 * so a link escaping `/c` or climbing above it fails closed.
 *
 * `node -e npmCommandProof -- <root> <name> <version> <command> <executable>
 * <packageManifest> <c> <recorderPath> <path> <recorderSha256> <output>`
 *
 * `executable` is the recorder-moved `.malm-real-<command>`; `recorderPath` is
 * the wrapped command path whose bytes must hash to `recorderSha256`. `path` is
 * the candidate's PATH (a Malm-controlled constant, not a tenant file): the
 * proof walks it in order and requires the first `<command>` to be
 * `recorderPath` itself, so an earlier-PATH shadow the recorder would have
 * wrapped instead is refused.
 */
export const npmCommandProof = `
const { createHash } = require('node:crypto');
const { lstatSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } = require('node:fs');
const { basename, isAbsolute, join, relative, resolve } = require('node:path');
const [root, name, version, command, executable, packageManifest, c, recorderPath, pathValue, recorderSha256, output] = process.argv.slice(1);
${withinHelper}
${readDataHelper}
${resolveInHelper}
${pathShadowHelper}
const packageDirectory = within(resolve(root, name));
const manifest = JSON.parse(readData(resolve(packageDirectory, 'package.json')).toString('utf8'));
const packed = JSON.parse(readData(packageManifest).toString('utf8'));
const bin = packed.bin;
const target = typeof bin === 'string'
  ? (command === basename(name) ? bin : undefined)
  : (bin && Object.hasOwn(bin, command)
      ? bin[command]
      : (!bin && typeof packed.directories?.bin === 'string'
          ? packed.directories.bin + '/' + command
          : undefined));
if (manifest.name !== name || manifest.version !== version || packed.name !== name || packed.version !== version) {
  throw new Error('npm package identity differs from the requested distribution');
}
if (typeof target !== 'string' || isAbsolute(target)) {
  throw new Error('npm package does not declare this command');
}
const expected = within(resolve(packageDirectory, target));
const location = relative(packageDirectory, expected);
if (!location || isAbsolute(location) || location === '..' || location.startsWith('../') ||
    within(executable) !== expected) {
  throw new Error('npm command does not resolve to the requested package binary');
}
if (recorderSha256 && createHash('sha256').update(readData(recorderPath)).digest('hex') !== recorderSha256) {
  throw new Error('npm command is not wrapped by the Malm recorder');
}
// The recorder wraps the first command the candidate's PATH resolves, which is
// the literal "$dir/command" (the shell resolves only directory symlinks, not
// the command name). Require the first PATH hit's UNRESOLVED path to equal the
// proved location, so a tenant symlink earlier in PATH that aliases the proved
// command is refused rather than letting the recorder wrap (and at runtime run)
// the alias's own ".malm-real-<command>". See pathShadowHelper.
assertFirstPathHit(c, pathValue, command, recorderPath.slice(c.length));
writeFileSync(output, JSON.stringify({ name: manifest.name, version: manifest.version }), { flag: 'wx', mode: 0o600 });
`;

/**
 * Read the installed distribution's METADATA, entry_points.txt and RECORD as
 * files (never the candidate's interpreter). The command must be declared as a
 * console script, its `.malm-real-<command>` bytes must match the RECORD hash,
 * and the wrapped command path must hash to the recorder script, or the build
 * fails closed. Names are compared per PEP 503.
 *
 * `node -e pythonCommandProof -- <libRoot> <name> <version> <command> <binDir>
 * <c> <path> <recorderSha256> <output>`
 *
 * `path` is the candidate's PATH (a Malm-controlled constant, not a tenant
 * file); the proof walks it in order and requires the first `<command>` to be
 * the proved `binDir/<command>`, so an earlier-PATH shadow is refused.
 */
export const pythonCommandProof = `
const { createHash } = require('node:crypto');
const { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } = require('node:fs');
const { isAbsolute, join, resolve } = require('node:path');
const [libRootArg, name, version, command, binDirArg, c, pathValue, recorderSha256, output] = process.argv.slice(1);
${withinHelper}
${readDataHelper}
${resolveInHelper}
${pathShadowHelper}
// Mirrors normalisePep503 in python-identity.ts; this proof runs as a bare
// node -e script in the offline proof stage, so it cannot import that module.
const normalise = (value) => value.toLowerCase().replace(/[-_.]+/g, '-');
const libRoot = within(libRootArg);
const binDir = within(binDirArg);
let sitePackages;
for (const entry of readdirSync(libRoot)) {
  if (!entry.startsWith('python3.')) continue;
  const candidate = join(libRoot, entry, 'site-packages');
  if (existsSync(candidate)) { sitePackages = within(candidate); break; }
}
if (!sitePackages) throw new Error('python distribution site-packages not found');
let distInfo;
let metaName;
let metaVersion;
for (const entry of readdirSync(sitePackages)) {
  if (!entry.endsWith('.dist-info')) continue;
  const metadata = readData(join(sitePackages, entry, 'METADATA')).toString('utf8');
  const found = metadata.match(/^Name:\\s*(.+)$/m);
  if (found && normalise(found[1].trim()) === normalise(name)) {
    distInfo = within(join(sitePackages, entry));
    metaName = found[1].trim();
    const versionMatch = metadata.match(/^Version:\\s*(.+)$/m);
    metaVersion = versionMatch ? versionMatch[1].trim() : undefined;
    break;
  }
}
if (!distInfo || normalise(metaName) !== normalise(name) || !metaVersion) {
  throw new Error('python distribution is not installed');
}
if (metaVersion !== version) {
  throw new Error('python package version differs from the requested distribution');
}
const entryPoints = readData(join(distInfo, 'entry_points.txt')).toString('utf8');
let inScripts = false;
let declared = false;
for (const line of entryPoints.split('\\n')) {
  const trimmed = line.trim();
  if (/^\\[[^\\]]+\\]$/.test(trimmed)) {
    inScripts = trimmed === '[console_scripts]' || trimmed === '[scripts]';
    continue;
  }
  if (inScripts) {
    const eq = trimmed.indexOf('=');
    if (eq > 0 && trimmed.slice(0, eq).trim() === command) { declared = true; break; }
  }
}
if (!declared) throw new Error('python package does not declare this command');
const commandLocation = within(join(binDir, command));
const realCommand = recorderSha256 ? within(join(binDir, '.malm-real-' + command)) : commandLocation;
if (recorderSha256 && createHash('sha256').update(readData(commandLocation)).digest('hex') !== recorderSha256) {
  throw new Error('python command is not wrapped by the Malm recorder');
}
// The recorder wraps the first command the candidate's PATH resolves, which is
// the literal "$dir/command". Require the first PATH hit's UNRESOLVED path to
// equal the proved location, so a tenant symlink earlier in PATH that aliases
// the proved command is refused. See pathShadowHelper.
assertFirstPathHit(c, pathValue, command, binDirArg.slice(c.length) + '/' + command);
const record = readData(join(distInfo, 'RECORD')).toString('utf8');
const commandDigest = createHash('sha256').update(readData(realCommand)).digest('base64url');
let owned = false;
for (const line of record.split('\\n')) {
  const parts = line.split(',');
  if (parts.length < 3) continue;
  if (isAbsolute(parts[0])) {
    throw new Error('python RECORD entry is absolute: ' + parts[0]);
  }
  if (resolve(sitePackages, parts[0]) === commandLocation) {
    owned = parts[1] === 'sha256=' + commandDigest;
    break;
  }
}
if (!owned) throw new Error('python command is not owned by the requested distribution');
writeFileSync(output, JSON.stringify({ name: metaName, version: metaVersion }), { flag: 'wx', mode: 0o600 });
`;

/**
 * Summarize an installed plugin as data: an npm package's verified `{name, version}`
 * plus every path under the plugin root (the top-level `node_modules` excluded),
 * with the text of small `.json` files. The builder rebuilds that tree in a scratch
 * directory and runs the ordinary plugin inspection on it. Links are refused, as
 * in a host-prepared plugin.
 *
 * `node -e pluginTreeProof -- <c> <root> <name> <version> <output>`
 */
export const pluginTreeProof = `
const { lstatSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } = require('node:fs');
const { isAbsolute, join, relative } = require('node:path');
const [c, root, name, version, output] = process.argv.slice(1);
${withinHelper}
${readDataHelper}
${resolveInHelper}
const base = within(root);
// An empty name skips the npm identity check: Git, marketplace and folder plugins are pinned by their snapshot digest.
if (name) {
  const manifest = JSON.parse(readData(base + '/package.json').toString('utf8'));
  if (manifest.name !== name || manifest.version !== version) {
    throw new Error('plugin package identity differs from the requested distribution');
  }
}
const entries = [];
const walk = (directory, prefix) => {
  for (const item of readdirSync(directory).sort()) {
    if (prefix === '' && item === 'node_modules') continue;
    const path = directory + '/' + item;
    const info = lstatSync(path);
    const local = prefix + item;
    if (info.isDirectory()) {
      entries.push({ path: local, kind: 'directory' });
      walk(path, local + '/');
    } else if (info.isFile()) {
      const small = info.size <= 262144 && local.endsWith('.json');
      entries.push({ path: local, kind: 'file', ...(small ? { content: readFileSync(path, 'utf8') } : {}) });
    } else {
      throw new Error('Plugin archives must contain regular files and directories; links are not supported.');
    }
    if (entries.length > 20000) throw new Error('plugin package has too many files');
  }
};
walk(base, '');
writeFileSync(output, JSON.stringify(name ? { name, version, entries } : { entries }), { flag: 'wx', mode: 0o600 });
`;
