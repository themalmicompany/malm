import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { EvalScenario } from '@malm/eval-contracts';
import { errorCode } from '@malm/os-compat';

/** Only explicitly selected local inputs are retained; symlinks cannot import other host files. */
export const readScenarioPreparation = async (directory: string, scenario: EvalScenario) => {
  const preparation = scenario.preparation;
  if (!preparation) {
    return [];
  }
  const root = await realpath(directory);
  const entries: { path: string; bytes: Buffer | null; mode: number }[] = [];
  const locate = async (path: string) => {
    const target = resolve(root, path);
    const within = relative(root, target);
    if (isAbsolute(path) || !within || within === '..' || within.startsWith(`..${sep}`)) {
      throw new Error(
        `Scenario ${scenario.id}: preparation path "${path}" must be a relative path inside the evaluation folder, not the folder itself. Select a dedicated input folder or Bash script beside eval.json.`,
      );
    }
    if ((await realpath(target)) !== target) {
      throw new Error(
        `Scenario ${scenario.id}: preparation path "${path}" uses a symbolic link. Copy the actual input into the evaluation folder and reference that copy.`,
      );
    }
    return target;
  };
  const retain = async (source: string, destination: string): Promise<void> => {
    const stat = await lstat(source);
    if (stat.isDirectory()) {
      entries.push({ path: destination, bytes: null, mode: 0o755 });
      for (const name of await readdir(source)) {
        await retain(join(source, name), join(destination, name));
      }
    } else if (stat.isFile()) {
      entries.push({
        path: destination,
        bytes: await readFile(source),
        mode: 0o644 | (stat.mode & 0o111),
      });
    } else {
      throw new Error(
        `Scenario ${scenario.id}: preparation contains a symlink or special file at "${source}". Supply regular files and folders only.`,
      );
    }
  };
  try {
    if (preparation.directory) {
      const source = await locate(preparation.directory);
      if (!(await lstat(source)).isDirectory()) {
        throw new Error(
          `Scenario ${scenario.id}: preparation.directory must name a folder whose contents will be copied into the trial working directory.`,
        );
      }
      await retain(source, 'files');
      if (
        entries.some((entry) =>
          ['files/setup.sh', 'files/.malm-preparation.sh'].includes(entry.path),
        )
      ) {
        throw new Error(
          `Scenario ${scenario.id}: setup.sh and .malm-preparation.sh are reserved at the input-folder root. Move the script outside preparation.directory and declare it with preparation.script.`,
        );
      }
    }
    if (preparation.script) {
      const source = await locate(preparation.script);
      if (!(await lstat(source)).isFile()) {
        throw new Error(
          `Scenario ${scenario.id}: preparation.script must name a regular Bash file, not a folder.`,
        );
      }
      await retain(source, 'script.sh');
    }
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined) {
      throw new Error(
        `Scenario ${scenario.id}: preparation inputs could not be read (${code}). Check preparation.directory/script relative to eval.json and their read permissions. No script was executed.`,
        { cause: error },
      );
    }
    throw error;
  }
  return entries;
};

/** Freeze source bytes once per scenario; Harbor copies them separately into each trial. */
export const writeScenarioPreparation = async (input: {
  evaluationDirectory: string;
  evidenceDirectory: string;
  taskDirectory: string;
  scenario: EvalScenario;
  retain?: boolean;
}) => {
  const entries = await readScenarioPreparation(input.evaluationDirectory, input.scenario);
  if (!input.scenario.preparation) {
    return;
  }
  const retained = join(input.evidenceDirectory, input.scenario.id);
  const workdir = join(input.taskDirectory, 'steps/task/workdir');
  if (input.retain !== false) {
    await mkdir(retained, { recursive: true, mode: 0o700 });
  }
  await mkdir(workdir, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    const saved = join(retained, entry.path);
    const staged = join(
      workdir,
      entry.path === 'script.sh' ? '.malm-preparation.sh' : relative('files', entry.path),
    );
    if (entry.bytes === null) {
      if (input.retain !== false) {
        await mkdir(saved, { recursive: true, mode: 0o700 });
      }
      await mkdir(staged, { recursive: true, mode: entry.mode });
      continue;
    }
    if (input.retain !== false) {
      await mkdir(dirname(saved), { recursive: true, mode: 0o700 });
      await writeFile(saved, entry.bytes, { mode: 0o600 });
    }
    await mkdir(dirname(staged), { recursive: true, mode: 0o755 });
    await writeFile(staged, entry.bytes, { mode: entry.mode });
  }
  if (input.scenario.preparation.script) {
    // Harbor bind-mounts agent logs, so setup output survives even if setup fails
    // before normal artifact collection. No prompt or model call performs setup.
    await writeFile(
      join(workdir, 'setup.sh'),
      [
        '#!/usr/bin/env bash',
        'exec >>/logs/agent/scenario-preparation.log 2>&1',
        'printf "%s preparation started\\n" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
        'bash ./.malm-preparation.sh',
        'status=$?',
        'rm -f ./.malm-preparation.sh',
        'printf "%s preparation exited %s\\n" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$status"',
        'exit "$status"',
        '',
      ].join('\n'),
      { mode: 0o644 },
    );
  }
};
