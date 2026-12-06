/**
 * Malm-controlled proof and probe tools.
 *
 * Tenant install/build code runs as root inside the candidate before the proof
 * and probe steps (npm lifecycle scripts, git build commands, Python sdists).
 * It can replace any tool those steps later resolve through PATH — `/bin/sh`,
 * `cat`, `sha256sum`, `mv`, `cp`, `node`, … — and so forge its own identity.
 *
 * Only the proof stage (`FROM malm-tools`, Malm's own rootfs) is trusted: it
 * binds the candidate read-only at `/c` and reads every fact as data, so nothing
 * there resolves through the candidate's PATH, loader or libc. The CLI recorder
 * RUN is the exception — it must mutate the candidate (rename the command and
 * drop in the wrapper), so it runs inside the candidate through the read-only
 * `MALM_TOOLS_MOUNT`; those tools still run against the candidate's loader and
 * libc, and `command -v` is a PATH lookup, so that step is best-effort and
 * asserts no identity.
 */

/** Where the Malm-controlled tools stage is mounted or copied. */
export const MALM_TOOLS = '/opt/malm-tools';

/** Stage pinning the trusted base's tools before any tenant code runs. */
export const MALM_TOOLS_STAGE = 'FROM malm-base AS malm-tools';

/** Read-only bind mount exposing the pinned tools to a single RUN step. */
export const MALM_TOOLS_MOUNT = `--mount=type=bind,from=malm-tools,target=${MALM_TOOLS},ro`;

const at = (absolutePath: string) => `${MALM_TOOLS}${absolutePath}`;

/** Absolute paths to the Malm-controlled tools, resolved never through PATH. */
export const malmTools = {
  sh: at('/bin/sh'),
  mv: at('/usr/bin/mv'),
  cp: at('/usr/bin/cp'),
  chmod: at('/usr/bin/chmod'),
  mkdir: at('/usr/bin/mkdir'),
  chown: at('/usr/bin/chown'),
  dirname: at('/usr/bin/dirname'),
} as const;

/** Tooling for the CLI recorder's candidate-stage steps. */
export const recorderTooling = {
  mount: MALM_TOOLS_MOUNT,
  sh: malmTools.sh,
  mkdir: malmTools.mkdir,
  chown: malmTools.chown,
  mv: malmTools.mv,
  dirname: malmTools.dirname,
  cp: malmTools.cp,
  chmod: malmTools.chmod,
} as const;

/**
 * The proof stage never executes Malm tools inside the candidate. It runs `FROM
 * malm-tools` (Malm's own rootfs, where the tools live at their native paths) and
 * binds the candidate read-only at /c, reading every fact as data.
 */
export const CANDIDATE_ROOT = '/c';
export const CANDIDATE_DATA_MOUNT = `--mount=type=bind,from=malm-candidate,target=${CANDIDATE_ROOT},ro`;

/** Native absolute paths in the `FROM malm-tools` data stage (no mount needed). */
export const dataTools = {
  sh: '/bin/sh',
  node: '/usr/local/bin/node',
} as const;
