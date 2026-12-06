import { cp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { objectChunkSchema } from '@malm/contracts';

import { runtimeRegistryReference } from '@malm/eval-contracts';
import type { EvalConfig, PreparedEvalRuntime } from '@malm/eval-contracts';
import { configureEvaluationAgent } from '../../agents/configure-agent.ts';
import { evaluationRuntimeFile } from '../../runtime-file.ts';

import { executePreparationDocker as execute } from '../docker/runner.ts';
import { currentPreparationDocker } from '../docker/context.ts';
import { preparationPodRegistryHost } from '../pod-mode.ts';
import {
  imageExists,
  readRuntimeImages,
  requireRuntimeImage,
  selectRuntimeImage,
} from './runtime-images.ts';
import { cliRecorderMetadata } from './cli-recorder.ts';

const platform = (): 'linux/amd64' | 'linux/arm64' =>
  process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';

const digest = (value: string | Uint8Array): string =>
  createHash('sha256').update(value).digest('hex');

export const runtimeImageRecipe = async (config: Pick<EvalConfig, 'agents'>) => {
  const agentInstallations = [
    ...new Map(
      config.agents
        .map((agent) => configureEvaluationAgent(agent))
        .map(({ installation }) => [installation.id, installation]),
    ).values(),
  ].sort((a, b) => a.id.localeCompare(b.id));
  const base = await readFile(
    evaluationRuntimeFile('preparation/runtime/agents.Dockerfile'),
    'utf8',
  );
  const recipe = `${base}\n${agentInstallations.map(({ dockerfile }) => dockerfile).join('\n')}\nUSER malm\nWORKDIR /workspace\n`;
  const readiness = evaluationRuntimeFile('preparation/interfaces/mcp-readiness');
  for (const script of ['inspect-http.mjs', 'inspect-stdio.mjs']) {
    await readFile(join(readiness, script));
  }
  const recorder = await readFile(evaluationRuntimeFile('evidence/cli-recorder/cli-recorder.mjs'));
  const hash = createHash('sha256').update(`${platform()}\n${recipe}`).update(digest(recorder));
  for (const name of (await readdir(readiness)).sort()) {
    hash.update(JSON.stringify([name, digest(await readFile(join(readiness, name)))]));
  }
  const image = `malm-eval-runtime:${hash.digest('hex')}`;
  return { image, agentInstallations, recipe, readiness, recorder };
};

export const ensureRuntimeImage = async (
  config: Pick<EvalConfig, 'agents'>,
  directory: string,
): Promise<PreparedEvalRuntime> => {
  const context = currentPreparationDocker();
  if (context) {
    const catalog = await readRuntimeImages();
    const image = selectRuntimeImage(
      catalog.images,
      'agent',
      config.agents.map((agent) => configureEvaluationAgent(agent).installation.id),
    );
    if (context.runner === 'pod') {
      // Every deploy already pushes and verifies these images by digest, and the
      // run pod pulls its image from the cluster, so there is no local image to
      // inspect here. Cloud and k3d differ only in the published host.
      return {
        kind: 'docker',
        image: runtimeRegistryReference(preparationPodRegistryHost(), image.image_id),
        image_id: image.image_id,
        platform: catalog.platform,
        working_directory: '/workspace',
        agent_installations: image.installations,
      };
    }
    await requireRuntimeImage(image);
    return inspectRuntime(image.image_id, image.installations);
  }
  const { image, agentInstallations, recipe, readiness, recorder } =
    await runtimeImageRecipe(config);
  if (!(await imageExists(image))) {
    await cp(readiness, join(directory, 'mcp-readiness-check'), { recursive: true });
    await writeFile(join(directory, 'cli-recorder.mjs'), recorder);
    const dockerfile = join(directory, 'runtime.Dockerfile');
    await writeFile(dockerfile, recipe);
    await execute([
      'build',
      '--platform',
      platform(),
      '--tag',
      image,
      '--file',
      dockerfile,
      directory,
    ]);
  }
  return inspectRuntime(
    image,
    agentInstallations.map(({ id }) => id),
  );
};

const inspectRuntime = async (image: string, agents: string[]): Promise<PreparedEvalRuntime> => {
  const inspected = await execute(['image', 'inspect', '--format', '{{.Id}}', image]);
  return {
    kind: 'docker',
    image,
    image_id: inspected.stdout.trim(),
    platform: platform(),
    working_directory: '/workspace',
    agent_installations: agents,
  };
};

export const buildNpmArchiveImage = async (input: {
  directory: string;
  command: string;
  recordCli: boolean;
  baseImage: PreparedEvalRuntime;
}): Promise<PreparedEvalRuntime> => {
  // Customer-derived images may be reused only within the same organization.
  const recipe = await readFile(
    evaluationRuntimeFile('preparation/sources/npm/npm-archive.Dockerfile'),
  );
  const hash = createHash('sha256').update(
    JSON.stringify({
      organization: currentPreparationDocker()?.preparation.owner.org_id ?? 'local',
      platform: platform(),
      base: input.baseImage.image_id,
      command: input.command,
      record_cli: input.recordCli,
    }),
  );
  hash.update(digest(recipe));
  const archiveHash = createHash('sha256');
  for await (const chunk of createReadStream(join(input.directory, 'candidate.tgz'))) {
    archiveHash.update(objectChunkSchema.parse(chunk));
  }
  hash.update(archiveHash.digest('hex'));
  const image = `malm-eval-${hash.digest('hex')}`;
  const describe = async () => {
    const runtime = await inspectRuntime(image, input.baseImage.agent_installations);
    return input.recordCli
      ? {
          ...runtime,
          cli_recorder: cliRecorderMetadata(
            input.baseImage.image_id,
            [input.command],
            await readFile(evaluationRuntimeFile('evidence/cli-recorder/cli-recorder.mjs')),
          ),
        }
      : runtime;
  };
  if (await imageExists(image)) {
    return describe();
  }
  const dockerfile = join(input.directory, 'Dockerfile');
  await writeFile(dockerfile, recipe);
  await execute([
    'build',
    '--platform',
    platform(),
    '--tag',
    image,
    '--build-arg',
    `COMMAND=${input.command}`,
    '--build-arg',
    `RECORD_CLI=${input.recordCli ? '1' : '0'}`,
    '--build-arg',
    `BASE_IMAGE=${input.baseImage.image}`,
    '--file',
    dockerfile,
    input.directory,
  ]);
  return describe();
};
