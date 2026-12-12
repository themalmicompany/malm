import { chmod, cp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  preparationLocalSourcePath,
  type preparationBuilderRequestSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { PreparationPodError } from '../../pod-mode.ts';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import { cliRecorderInstructions } from '../../runtime/cli-recorder.ts';
import { DiskAllowanceError, runPreparationBuild } from './probe-build.ts';
import { recipeFor, type Recipe } from './recipe.ts';
import { PLUGIN_FOLDER, pluginRecipe } from './plugin-recipe.ts';
import { fetchBuilderDownloadSource } from './download-source.ts';
import { readBuilderLocalSource, stagePluginFolder } from './local-source.ts';
import { MALM_TOOLS_STAGE, recorderTooling } from './malm-tools.ts';
import { outputRoot, type PreparationBuild } from './builder-artifacts.ts';

export type BuilderRequest = z.infer<typeof preparationBuilderRequestSchema>;
export type PluginInterface = Extract<BuilderRequest['interface'], { kind: 'plugin' }>;

/** An executable staged into the build context, with the bytes' verified sha256. */
export type StagedSource = {
  file?: string | undefined;
  interpreter?: string | undefined;
  sha256?: string | undefined;
};

const localSourceFile = 'local-source';

/**
 * Copy a verified local or downloaded executable into the build context, or stage an
 * uploaded plugin folder; other sources stage nothing.
 */
export const stageSource = async (
  request: BuilderRequest,
  context: string,
  signal: AbortSignal,
): Promise<StagedSource> => {
  const { source, runtime_base: base } = request;
  if (source?.kind === 'local') {
    if (!request.local_source) {
      throw new PreparationPodError(
        'PREPARATION_LOCAL_SOURCE_INVALID',
        'The builder request is missing the verified local executable checksum and size.',
      );
    }
    const plugin = request.interface.kind === 'plugin';
    const local = await readBuilderLocalSource({
      sourcePath: preparationLocalSourcePath,
      expected: request.local_source,
      platform: plugin ? undefined : base.platform,
      signal,
    });
    if (plugin) {
      await stagePluginFolder(local.body, join(context, PLUGIN_FOLDER));
      return {};
    }
    await writeFile(join(context, localSourceFile), local.body, { mode: 0o600, flag: 'wx' });
    return {
      file: localSourceFile,
      sha256: request.local_source.sha256,
      interpreter: local.interpreter,
    };
  }
  if (source?.kind === 'download') {
    const downloaded = await fetchBuilderDownloadSource(source, base.platform, signal);
    await writeFile(join(context, localSourceFile), downloaded.body, { mode: 0o600, flag: 'wx' });
    return { file: localSourceFile, sha256: source.sha256, interpreter: downloaded.interpreter };
  }
  return {};
};

export const chooseRecipe = async ({
  request,
  plugin,
  command,
  context,
  recorderSha256,
  staged,
}: {
  request: BuilderRequest;
  plugin: PluginInterface | undefined;
  command: string | undefined;
  context: string;
  recorderSha256: string;
  staged: StagedSource;
}): Promise<Recipe> => {
  const { source } = request;
  if (plugin && source) {
    return pluginRecipe(source, plugin.format, context);
  }
  if (source?.kind === 'marketplace') {
    throw new Error('Marketplace sources load plugins, not commands.');
  }
  if (!source || !command) {
    return { sourceRecipe: 'FROM malm-base AS installed' };
  }
  return recipeFor({
    source,
    command,
    context,
    // A stdio server keeps its real executable: the recorder buffers output through pipes.
    recorderSha256: request.interface.kind === 'mcp-stdio' ? undefined : recorderSha256,
    localSourceFile: staged.file,
    localInterpreter: staged.interpreter,
  });
};

export const stageRuntimeFiles = async (recorderScript: string, context: string) => {
  await cp(recorderScript, join(context, 'cli-recorder.mjs'));
  const mcpReadiness = join(context, 'mcp-readiness-check');
  await cp(evaluationRuntimeFile('preparation/interfaces/mcp-readiness'), mcpReadiness, {
    recursive: true,
  });
  // The sealed runtime is read-only (0555 dirs); make the copied directory
  // writable so the finally-block cleanup can unlink its files.
  await chmod(mcpReadiness, 0o700);
};

/**
 * The candidate stage of a build: Malm's tools from the base, the source
 * recipe, then the CLI recorder and the identity facts. Shared by the isolated
 * builder's Dockerfile and the provider's.
 */
export const candidateRecipe = (recipe: Recipe, recorded: readonly string[], stdio: boolean) =>
  [
    MALM_TOOLS_STAGE,
    recipe.sourceRecipe,
    'FROM installed AS candidate',
    'USER root',
    'RUN printf \'export PATH="%s:$PATH"\\n\' "$PATH" > /etc/profile.d/malm-candidate-path.sh',
    ...(recorded.length && !stdio ? cliRecorderInstructions([...recorded], recorderTooling) : []),
    // Facts written last, after the recorder, so tenant code cannot rewrite them.
    ...(recipe.facts ?? []),
    'WORKDIR /workspace',
    '',
  ].join('\n');

const probeSpec = (
  recipe: Recipe,
  command: string | undefined,
  readinessArgs: readonly string[] | undefined,
) => ({
  ...(command ? { command } : {}),
  workdir: '/workspace',
  ...(recipe.files ? { files: recipe.files } : {}),
  ...(recipe.dynamicExecutable ? { dynamicExecutable: recipe.dynamicExecutable } : {}),
  ...(recipe.proof ? { proof: recipe.proof } : {}),
  ...(readinessArgs ? { readinessArgs } : {}),
});

export const buildCandidate = async ({
  request,
  address,
  context,
  recipe,
  recorded,
  command,
  readinessArgs,
  signal,
}: {
  request: BuilderRequest;
  address: string;
  context: string;
  recipe: Recipe;
  recorded: string[];
  command: string | undefined;
  readinessArgs: readonly string[] | undefined;
  signal: AbortSignal;
}): Promise<PreparationBuild> => {
  const base = request.runtime_base;
  try {
    return await runPreparationBuild({
      build: {
        address,
        platform: base.platform,
        context,
        ...(recipe.git ? { git: recipe.git } : {}),
      },
      directory: outputRoot,
      stageBaseScript: evaluationRuntimeFile('preparation/docker/build/stage_base.py'),
      runtimeBase: { ...base, unpackedBytes: base.unpacked_bytes },
      diskBytes: request.disk_bytes,
      candidateRecipe: candidateRecipe(recipe, recorded, request.interface.kind === 'mcp-stdio'),
      probes: probeSpec(recipe, command, readinessArgs),
      timeoutMs: request.timeout_ms,
      signal,
    });
  } catch (error) {
    if (error instanceof DiskAllowanceError) {
      throw new PreparationPodError(error.code, error.message);
    }
    throw error;
  }
};
