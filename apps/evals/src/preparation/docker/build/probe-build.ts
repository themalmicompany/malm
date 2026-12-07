import { execFile } from 'node:child_process';
import { chmodSync, readdirSync, rmSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildctlBuildArguments } from './buildctl-command.ts';
import { CANDIDATE_DATA_MOUNT, CANDIDATE_ROOT, dataTools } from './malm-tools.ts';
import { probeFactsScript } from './probe-facts.ts';
import type { DataProof, ProbeFile } from './recipe.ts';

/** Stable refusal for exceeding the request's disk allowance, mapped to a pod error upstream. */
export class DiskAllowanceError extends Error {
  readonly code = 'PREPARATION_POD_DISK_ALLOWANCE_EXCEEDED';

  constructor(message: string) {
    super(message);
    this.name = 'DiskAllowanceError';
  }
}

type CandidateBuild = Extract<
  Parameters<typeof buildctlBuildArguments>[0],
  { target: 'candidate' }
>;

type Probes = {
  /** Absent for a remote MCP server, which installs no command. */
  command?: string;
  workdir: string;
  files?: readonly ProbeFile[];
  dynamicExecutable?: string;
  proof?: DataProof;
  readinessArgs?: readonly string[];
};

/**
 * Assemble the probe Dockerfile. Facts and identity proofs run in a proof stage
 * (`FROM malm-tools`) that binds the candidate read-only at `/c` and reads every
 * file as data; no Malm tool executes inside the candidate. Readiness, the
 * loader listing and `command -v` run in a separate behaviour stage
 * (`FROM malm-candidate`) because their evidence is behavioural and tenant code
 * legitimately runs there. The behaviour stage is declared before the proof
 * stage mounts it, because BuildKit only lets a mount/COPY reference a stage
 * defined earlier.
 */
export const probeRecipe = (platform: CandidateBuild['platform'], probes: Probes) => {
  if (
    (probes.command !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(probes.command)) ||
    !/^\/[a-zA-Z0-9_./-]*$/u.test(probes.workdir)
  ) {
    throw new Error('Invalid candidate probe command or working directory.');
  }
  const loader =
    platform === 'linux/arm64' ? '/lib/ld-linux-aarch64.so.1' : '/lib64/ld-linux-x86-64.so.2';
  const { readinessArgs } = probes;
  // A proof (npm/python) writes file-0; file probes then start at file-1.
  const fileOffset = probes.proof ? 1 : 0;
  const commands = [
    // Behaviour stage: the candidate's own code runs (readiness, loader, command -v).
    // Declared first so the proof stage's read-only mount of it (below) names a
    // stage BuildKit has already seen — a mount/COPY may only reference an
    // earlier stage.
    'FROM malm-candidate AS malm-behaviour',
    'USER malm',
    `WORKDIR ${probes.workdir}`,
    ...(probes.command === undefined
      ? []
      : ['-c', '-lc'].map(
          (mode) =>
            `RUN --network=none ${JSON.stringify([
              '/bin/sh',
              mode,
              'command -v "$1" >/dev/null',
              'probe-command',
              probes.command,
            ])}`,
        )),
    ...(probes.dynamicExecutable
      ? [
          `RUN --network=none ${JSON.stringify([
            '/bin/sh',
            '-ec',
            'if ! "$1" --list "$2" > /tmp/malm-loader.txt 2>&1; then grep -qx "statically linked" /tmp/malm-loader.txt; fi',
            'probe-loader',
            loader,
            probes.dynamicExecutable,
          ])}`,
        ]
      : []),
    ...(readinessArgs === undefined || probes.command === undefined
      ? []
      : ['-c', '-lc'].map(
          (mode) =>
            `RUN --network=none ${JSON.stringify([
              '/bin/sh',
              mode,
              'exec "$@" > /tmp/malm-readiness 2>&1',
              'readiness',
              probes.command,
              ...readinessArgs,
            ])}`,
        )),
    // Marker written last, so the proof stage's `test -f` only passes when every
    // behavioural check above has completed.
    `RUN --network=none ${JSON.stringify(['/bin/sh', '-ec', 'printf "ok\\n" > /tmp/malm-behaviour-ok'])}`,
    // Proof stage: Malm's own rootfs, candidate read-only at /c.
    'FROM malm-tools AS malm-probes',
    'USER root',
    `RUN --network=none ${JSON.stringify([dataTools.sh, '-ec', 'mkdir -m 755 /malm-probes'])}`,
    ...(probes.proof
      ? [
          `RUN --network=none ${CANDIDATE_DATA_MOUNT} ${JSON.stringify([
            dataTools.node,
            '-e',
            probes.proof.script,
            '--',
            ...probes.proof.args,
          ])}`,
        ]
      : []),
    ...(probes.files ?? []).map(({ kind, path }, index) => {
      if (!path.startsWith('/') || path.includes('\0')) {
        throw new Error('Invalid candidate file probe.');
      }
      return `RUN --network=none ${CANDIDATE_DATA_MOUNT} ${JSON.stringify([
        dataTools.node,
        '-e',
        probeFactsScript,
        '--',
        CANDIDATE_ROOT,
        kind,
        `${CANDIDATE_ROOT}${path}`,
        `/malm-probes/file-${String(fileOffset + index)}`,
      ])}`;
    }),
    `RUN --network=none ${JSON.stringify([dataTools.sh, '-ec', 'printf "verified\\n" > /malm-probes/verified'])}`,
    // The output stage only COPYs from malm-probes, so BuildKit would otherwise
    // never build malm-behaviour. Mounting it here (and asserting its marker)
    // forces every readiness / command -v / loader check to actually run.
    `RUN --network=none --mount=type=bind,from=malm-behaviour,target=/behaviour,ro ${JSON.stringify([dataTools.sh, '-ec', 'test -f /behaviour/tmp/malm-behaviour-ok'])}`,
    'FROM scratch AS malm-probe-output',
    'COPY --from=malm-probes /malm-probes/ /',
  ];
  return [...commands, ''].join('\n');
};

const removeLayout = async (directory: string) => {
  // The stager seals the store. Unseal directories before removing it.
  for (const path of ['layout', 'layout/blobs', 'layout/blobs/sha256']) {
    await chmod(join(directory, path), 0o700).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
  }
  await rm(directory, { force: true, recursive: true });
};

/**
 * Remove this run's `candidate-build-*` and `source-*` scratch directories. Used
 * by the SIGTERM/SIGINT handler so an interrupted build does not leak staging.
 */
export const removeBuilderScratch = (directory: string) => {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.startsWith('candidate-build-') || entry.startsWith('source-')) {
      const root = join(directory, entry);
      // `oci_archive.py` seals `layout`, `layout/blobs` and `layout/blobs/sha256`
      // at 0o500; restore write permission so a non-root rmSync can descend.
      for (const sub of ['base', 'candidate']) {
        for (const path of ['layout', 'layout/blobs', 'layout/blobs/sha256']) {
          try {
            chmodSync(join(root, sub, path), 0o700);
          } catch {
            // Not present yet (build interrupted early); removal still proceeds.
          }
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  }
};

/**
 * Run the shutdown sequence for a termination signal: abort the running buildctl
 * child, best-effort remove the scratch dirs, then exit with the signal's code.
 * Cleanup must never throw out of the handler — a sealed 0o500 layout can make
 * removal fail for a non-root builder, which must not turn a graceful 143/130
 * into an error exit.
 */
export const handleTerminationSignal = (
  code: number,
  abort: () => void,
  cleanup: () => void,
  exit: (code: number) => void = (code) => process.exit(code),
) => {
  abort();
  try {
    cleanup();
  } catch {
    // A sealed layout must not prevent the signal exit code.
  }
  exit(code);
};

/** Sum the regular-file bytes currently under a directory, following subdirectories. */
const diskUsage = async (directory: string): Promise<number> => {
  let total = 0;
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop();
    if (!current) {
      break;
    }
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (entry.isFile()) {
        total += (await stat(path)).size;
      }
    }
  }
  return total;
};

/**
 * The request's disk allowance bounds the builder's peak usage: at each stage the
 * previous layout and the just-written output coexist, so per-file limits alone can
 * still let combined outputs exceed the allowance. Refuse before cleanup runs.
 */
const enforceDiskAllowance = async (directory: string, allowance: number) => {
  const used = await diskUsage(directory);
  if (used > allowance) {
    throw new DiskAllowanceError(
      `The preparation builder staged ${String(used)} bytes, exceeding its ${String(
        allowance,
      )}-byte disk allowance.`,
    );
  }
};

/** Keep both outputs in builder-local scratch until the caller transfers them. */
export const runPreparationBuild = async (input: {
  build: Pick<CandidateBuild, 'address' | 'platform' | 'context' | 'git'>;
  directory: string;
  stageBaseScript: string;
  runtimeBase: {
    archive: string;
    digest: string;
    sha256: string;
    bytes: number;
    unpackedBytes: number;
  };
  diskBytes: number;
  /** A controller-generated recipe ending in the candidate stage. */
  candidateRecipe: string;
  probes: Probes;
  timeoutMs: number;
  signal: AbortSignal;
}) => {
  input.signal.throwIfAborted();
  const directory = await mkdtemp(join(input.directory, 'candidate-build-'));
  const baseDirectory = join(directory, 'base');
  const candidateDirectory = join(directory, 'candidate');
  const probesRecipeDirectory = join(directory, 'probe-recipe');
  const probesContext = join(directory, 'probe-context');
  const archive = join(directory, 'candidate.tar');
  const metadata = join(directory, 'candidate-metadata.json');
  const probesDirectory = join(directory, 'probes');
  const probesArchive = join(directory, 'probes.tar');
  const { address, platform } = input.build;
  const { runtimeBase, diskBytes } = input;
  const deadline = Date.now() + input.timeoutMs;
  const run = (file: string, args: string[]) => {
    input.signal.throwIfAborted();
    const timeout = deadline - Date.now();
    if (timeout <= 0) {
      throw new Error('Preparation build deadline elapsed.');
    }
    return new Promise<string>((resolve, reject) => {
      execFile(
        file,
        args,
        {
          signal: input.signal,
          timeout,
          killSignal: 'SIGKILL',
          maxBuffer: 1024 ** 2,
          env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: directory, DOCKER_CONFIG: directory },
        },
        (error, stdout, stderr) => {
          if (error) {
            const detail = stderr.trim() ? `: ${stderr.trim()}` : '';
            reject(new Error(`Preparation build subprocess failed${detail}`, { cause: error }));
          } else {
            resolve(stdout);
          }
        },
      );
    });
  };
  const stage = (...args: string[]) => run('/usr/bin/python3', [input.stageBaseScript, ...args]);
  const build = (limit: number, args: string[]) => stage('build', String(limit), ...args);
  let completed = false;
  try {
    await mkdir(probesRecipeDirectory, { mode: 0o700 });
    // The Dockerfile frontend reads .dockerignore even when the recipe uses no context files.
    await mkdir(probesContext, { mode: 0o700 });
    await writeFile(
      join(probesRecipeDirectory, 'Dockerfile'),
      probeRecipe(platform, input.probes),
      {
        flag: 'wx',
        mode: 0o600,
      },
    );
    await writeFile(join(directory, 'Dockerfile'), input.candidateRecipe, {
      flag: 'wx',
      mode: 0o600,
    });
    const base = { directory: join(baseDirectory, 'layout'), digest: runtimeBase.digest };
    const baseBytes = await stage(
      runtimeBase.archive,
      runtimeBase.sha256,
      String(runtimeBase.bytes),
      String(runtimeBase.unpackedBytes),
      base.digest,
      platform,
      baseDirectory,
      String(diskBytes),
    );
    await enforceDiskAllowance(directory, diskBytes);
    await build(
      diskBytes - Number(baseBytes),
      buildctlBuildArguments({
        ...input.build,
        target: 'candidate',
        dockerfileDirectory: directory,
        base,
        output: archive,
        metadata,
      }),
    );
    // buildctl writes its output and metadata group/world-writable (0666)
    // regardless of umask; tighten them so stage_base.py's stage_candidate
    // accepts the export (it refuses files with group/other write bits).
    await chmod(archive, 0o644);
    await chmod(metadata, 0o644);
    await enforceDiskAllowance(directory, diskBytes);
    const evidence = await stage(
      'candidate',
      archive,
      metadata,
      platform,
      candidateDirectory,
      String(diskBytes),
    );
    await enforceDiskAllowance(directory, diskBytes);
    const [digest, configDigest, remainingBytes] = evidence.trim().split(' ');
    if (!digest || !configDigest || !remainingBytes) {
      throw new Error('Candidate archive staging did not produce OCI evidence.');
    }
    await build(
      Number(remainingBytes),
      buildctlBuildArguments({
        address,
        platform,
        target: 'malm-probe-output',
        dockerfileDirectory: probesRecipeDirectory,
        context: probesContext,
        candidate: { directory: join(candidateDirectory, 'layout'), digest },
        tools: base,
        output: probesArchive,
      }),
    );
    await enforceDiskAllowance(directory, diskBytes);
    await removeLayout(candidateDirectory);
    await removeLayout(baseDirectory);
    await stage(
      'probes',
      probesArchive,
      probesDirectory,
      archive,
      String(diskBytes),
      String((input.probes.files?.length ?? 0) + (input.probes.proof ? 1 : 0)),
    );
    await enforceDiskAllowance(directory, diskBytes);
    await rm(probesArchive);
    await rm(probesRecipeDirectory, { force: true, recursive: true });
    await rm(probesContext, { force: true, recursive: true });
    await rm(join(directory, 'Dockerfile'));
    await rm(metadata);
    completed = true;
    return { directory, archive, digest, configDigest, probesDirectory };
  } finally {
    if (!completed) {
      await removeLayout(baseDirectory);
      await removeLayout(candidateDirectory);
      await rm(directory, { force: true, recursive: true });
    }
  }
};
