/**
 * Read one candidate file as data in the proof stage, refusing symlink escapes.
 *
 * The proof stage runs `FROM malm-tools` with the candidate bound read-only at
 * `/c`. A hostile tenant could plant a symlink at a probed path that points
 * outside `/c` (an absolute target resolves in Malm's rootfs, not the
 * candidate's). Each read therefore resolves the real path, requires it to stay
 * under `/c` and be a regular file within the probe allowance, then either emits
 * the raw bytes (`cat`) or a `sha256sum`-style `<hex>  <path>` line
 * (`sha256sum`).
 *
 * Run as `node -e probeFactsScript -- <c> <cat|sha256sum> <path> <output>`.
 */

/**
 * Shared read guard interpolated into the proof scripts (npm/python) and this
 * file probe. It closes over the enclosing script's `within` (from
 * `withinHelper`) plus `statSync`/`readFileSync`, resolves the candidate path
 * the way the candidate's kernel would under `/c`, requires a regular file
 * within the probe allowance, and returns the bytes.
 */
export const readDataHelper = `
const readData = (path) => {
  const resolved = within(path);
  const info = statSync(resolved);
  if (!info.isFile()) {
    throw new Error('candidate path is not a regular file: ' + path);
  }
  if (info.size > 134217728) {
    throw new Error('candidate file exceeds the probe allowance: ' + path);
  }
  return readFileSync(resolved);
};
`;

/**
 * Shared chroot-style resolver interpolated into the npm and Python proofs and
 * the file probe. It is the single resolution rule for every proof.
 *
 * It walks a candidate-relative absolute path component by component under
 * `/c`, following symlinks the way the candidate's own kernel would: an
 * absolute target re-roots at `/c`, a relative target resolves against the
 * current directory, and a `..` that would climb above `/c` fails closed
 * (throws) rather than clamping, so a link whose `..` escapes the candidate is
 * refused outright. It returns the resolved physical path under `/c`, or `null`
 * when a component does not exist, and fails closed beyond 40 symlink hops.
 * Unlike the proofs' old `within` (which realpathed against the proof stage's
 * own rootfs), it resolves the candidate's filesystem as seen from inside the
 * candidate.
 */
export const resolveInHelper = `
const resolveIn = (c, absPath) => {
  const segments = absPath.split('/').filter((segment) => segment !== '' && segment !== '.');
  let resolved = c;
  let remaining = segments;
  let hops = 0;
  while (remaining.length > 0) {
    const name = remaining[0];
    remaining = remaining.slice(1);
    if (name === '..') {
      if (resolved === c) {
        throw new Error('candidate path climbs above the candidate root: ' + absPath);
      }
      resolved = resolved.slice(0, resolved.lastIndexOf('/'));
      continue;
    }
    const candidate = join(resolved, name);
    let info;
    try {
      info = lstatSync(candidate);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        return null;
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      hops += 1;
      if (hops > 40) {
        throw new Error('candidate PATH link chain exceeds 40 hops: ' + absPath);
      }
      const target = readlinkSync(candidate);
      const targetSegments = target.split('/').filter((segment) => segment !== '' && segment !== '.');
      remaining = targetSegments.concat(remaining);
      if (isAbsolute(target)) {
        resolved = c;
      }
    } else {
      resolved = candidate;
    }
  }
  return resolved;
};
`;

/**
 * Shared candidate-path resolver interpolated into the proof scripts (npm/python)
 * and the file probe. It closes over the enclosing script's `c`, `resolveIn` and
 * `realpathSync`. It resolves the candidate path the way the candidate's kernel
 * would (`resolveIn`) and requires the proof-stage `realpathSync` to agree, so a
 * link whose absolute target escapes `/c` or whose `..` climbs above `/c` fails
 * closed with an error naming the path. The returned path is the agreed physical
 * path under `/c`.
 */
export const withinHelper = `
const within = (path) => {
  const real = realpathSync(path);
  if (real !== c && !real.startsWith(c + '/')) {
    throw new Error('candidate path resolves outside the candidate: ' + path);
  }
  const resolved = resolveIn(c, path.slice(c.length));
  if (resolved !== real) {
    throw new Error('candidate path resolves outside the candidate: ' + path);
  }
  return real;
};
`;

/**
 * Shared PATH-shadow guard interpolated into the npm and Python proofs.
 *
 * The CLI recorder wraps the first command `command -v` returns, which is the
 * literal `$dir/command` string: the shell resolves only directory symlinks (the
 * kernel does so transparently when it stats and renames the path), never the
 * command name itself. The proof must therefore require the first PATH hit's
 * UNRESOLVED path — the PATH directory resolved the way `resolveIn` does, with
 * the command name appended literally — to equal the proved location. Otherwise
 * a tenant symlink earlier in PATH that aliases the proved command would resolve
 * to the same physical path and pass, while the recorder wrapped (and at runtime
 * ran) the alias's own `.malm-real-<command>`. Anything uncertain fails closed
 * and the refusal names the offending path.
 *
 * `assertFirstPathHit(c, pathValue, command, provedPath)` throws unless the
 * first PATH hit equals `provedPath` (a candidate-relative path ending in
 * `'/' + command`) literally.
 */
export const pathShadowHelper = `
const assertFirstPathHit = (c, pathValue, command, provedPath) => {
  // Resolve only the proved directory, so the comparison uses the same physical
  // directory the walk below resolves for each PATH entry.
  const provedDir = provedPath.slice(0, provedPath.length - command.length - 1);
  const resolvedProved = resolveIn(c, provedDir) + '/' + command;
  let firstOnPath;
  for (const dir of pathValue.split(':')) {
    if (!dir) continue;
    const resolvedDir = resolveIn(c, dir);
    if (resolvedDir === null) continue;
    const literal = resolvedDir + '/' + command;
    const resolved = resolveIn(c, dir + '/' + command);
    if (resolved === null) continue;
    const info = lstatSync(resolved);
    if (info.isDirectory()) continue;
    if (!info.isFile()) {
      throw new Error('candidate PATH entry is not a regular file: ' + literal);
    }
    if ((info.mode & 0o111) === 0) continue;
    firstOnPath = literal;
    break;
  }
  if (firstOnPath !== resolvedProved) {
    throw new Error('candidate command is shadowed earlier in PATH: ' + firstOnPath);
  }
};
`;

export const probeFactsScript = `
const { createHash } = require('node:crypto');
const { lstatSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } = require('node:fs');
const { isAbsolute, join } = require('node:path');
const [c, kind, path, output] = process.argv.slice(1);
${resolveInHelper}
${withinHelper}
${readDataHelper}
const bytes = readData(path);
const text = kind === 'cat'
  ? bytes.toString('utf8')
  : createHash('sha256').update(bytes).digest('hex') + '  ' + path + '\\n';
writeFileSync(output, text, { flag: 'wx', mode: 0o600 });
`;
