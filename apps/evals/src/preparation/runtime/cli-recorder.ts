import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, toJsonValue, sha256 } from '@malm/contracts';
import { executableName } from '@malm/eval-contracts';
import type { EvalConfig, PreparedEvalCandidate } from '@malm/eval-contracts';
import { evaluationRuntimeFile } from '../../runtime-file.ts';
import { executePreparationDocker as execute } from '../docker/runner.ts';
import { imageExists } from './runtime-images.ts';

export const cliRecorderMetadata = (
  baseImageId: string,
  commands: readonly string[],
  script: Uint8Array,
): NonNullable<PreparedEvalCandidate['runtime']['cli_recorder']> => ({
  protocol: 'cli_recorder_v1',
  commands: [...commands],
  script_sha256: sha256(script),
  base_image_id: baseImageId,
});

/**
 * Malm-controlled tooling for the recorder's candidate-stage steps. When absent
 * (host Docker), the steps fall back to PATH lookup in the candidate image.
 */
export type RecorderTooling = {
  mount: string;
  sh: string;
  mkdir: string;
  chown: string;
  mv: string;
  dirname: string;
  cp: string;
  chmod: string;
};

const wrapCommand = (command: string, tooling?: RecorderTooling) =>
  `candidate="$(command -v ${command})" && test -n "$candidate" && ${tooling?.mv ?? 'mv'} "$candidate" "$(${tooling?.dirname ?? 'dirname'} "$candidate")/.malm-real-${command}" && ${tooling?.cp ?? 'cp'} /opt/malm-cli-recorder.mjs "$candidate" && ${tooling?.chmod ?? 'chmod'} 755 "$candidate"`;

export const cliRecorderInstructions = (
  commands: string[],
  tooling?: RecorderTooling,
): string[] => [
  'USER root',
  'COPY cli-recorder.mjs /opt/malm-cli-recorder.mjs',
  // Local readiness runs without Harbor's agent-log mount.
  tooling
    ? `RUN --network=none ${tooling.mount} ${JSON.stringify([tooling.sh, '-ec', `${tooling.mkdir} -p /logs/agent && ${tooling.chown} malm:malm /logs/agent`])}`
    : 'RUN mkdir -p /logs/agent && chown malm:malm /logs/agent',
  ...commands.map((command) =>
    tooling
      ? `RUN --network=none ${tooling.mount} ${JSON.stringify([tooling.sh, '-ec', wrapCommand(command, tooling)])}`
      : `RUN ${wrapCommand(command)}`,
  ),
  'USER malm',
];

const commandsFor = (config: EvalConfig, candidate: PreparedEvalCandidate) => {
  const commands =
    candidate.kind === 'cli'
      ? [candidate.command]
      : config.interface.kind === 'plugin'
        ? (config.interface.commands ?? [])
        : [];
  for (const command of commands) {
    executableName.parse(command);
  }
  if (new Set(commands).size !== commands.length) {
    throw new Error('CLI recorder commands must be unique.');
  }
  return commands;
};

export const requireCliRecorderRuntime = async (
  config: EvalConfig,
  candidate: PreparedEvalCandidate,
) => {
  const commands = commandsFor(config, candidate),
    recorder = candidate.runtime.cli_recorder;
  if (!commands.length && !recorder) {
    return;
  }
  if (
    !recorder ||
    !isDeepStrictEqual(recorder.commands, commands) ||
    recorder.base_image_id === candidate.runtime.image_id ||
    recorder.script_sha256 !==
      sha256(await readFile(evaluationRuntimeFile('evidence/cli-recorder/cli-recorder.mjs')))
  ) {
    throw new Error(
      'Prepared CLI recorder is missing or differs from the current runtime. Run malm eval setup again before starting a new execution.',
    );
  }
};

export const prepareCliRecorderRuntime = async (
  config: EvalConfig,
  candidate: PreparedEvalCandidate,
  directory: string,
): Promise<PreparedEvalCandidate> => {
  const commands = commandsFor(config, candidate);
  if (!commands.length) {
    return candidate;
  }
  const runtime = candidate.runtime;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/u.test(runtime.image)) {
    throw new Error('CLI recorder base image reference is invalid.');
  }
  if (runtime.cli_recorder) {
    await requireCliRecorderRuntime(config, candidate);
    return candidate;
  }
  const inspectBase = async () => {
    const image = await execute(['image', 'inspect', '--format', '{{.Id}}', runtime.image]);
    if (image.stdout.trim() !== runtime.image_id) {
      throw new Error('CLI recorder base image changed.');
    }
  };
  await inspectBase();
  const script = await readFile(evaluationRuntimeFile('evidence/cli-recorder/cli-recorder.mjs'));
  const recorder = cliRecorderMetadata(runtime.image_id, commands, script);
  const recipe = [`FROM ${runtime.image}`, ...cliRecorderInstructions(commands), ''].join('\n');
  const image = `malm-cli-recorder:${canonicalJson(toJsonValue({ recorder, recipe })).hash}`;
  if (await imageExists(image)) {
    await inspectBase();
    const inspected = await execute(['image', 'inspect', '--format', '{{.Id}}', image]);
    if (
      !/^sha256:[a-f0-9]{64}$/u.test(inspected.stdout.trim()) ||
      inspected.stdout.trim() === runtime.image_id
    ) {
      throw new Error('Cached CLI recorder does not identify a distinct pinned image.');
    }
    return {
      ...candidate,
      runtime: { ...runtime, image, image_id: inspected.stdout.trim(), cli_recorder: recorder },
    };
  }
  const context = join(directory, 'cli-recorder');
  await mkdir(context, { mode: 0o700 });
  await writeFile(join(context, 'cli-recorder.mjs'), script, { mode: 0o400, flag: 'wx' });
  await writeFile(join(context, 'Dockerfile'), recipe, { mode: 0o400, flag: 'wx' });
  await execute(['build', '--quiet', '--platform', runtime.platform, '--tag', image, context]);
  await inspectBase();
  const built = (await execute(['image', 'inspect', '--format', '{{.Id}}', image])).stdout.trim();
  if (!/^sha256:[a-f0-9]{64}$/u.test(built) || built === runtime.image_id) {
    throw new Error('CLI recorder preparation did not produce a distinct pinned image.');
  }
  return { ...candidate, runtime: { ...runtime, image, image_id: built, cli_recorder: recorder } };
};
