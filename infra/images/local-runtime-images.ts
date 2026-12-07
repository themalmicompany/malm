import { createHash } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { objectChunkSchema } from '@malm/contracts';
import type { EvalConfig } from '@malm/eval-contracts';
import {
  ensureRuntimeImage,
  runtimeImageRecipe,
} from '../../apps/evals/src/preparation/runtime/build-image.ts';
import {
  prepareReviewRuntime,
  reviewRuntimeRecipe,
} from '../../apps/evals/src/execution/review/runtime/prepare-runtime.ts';
import { runtimeImagesSchema } from '../../packages/eval-contracts/src/platform/runtime/images.schema.ts';
import { exportImage } from './runtime-images.ts';

const config: Pick<EvalConfig, 'agents'> = {
  agents: [
    {
      kind: 'claude',
      model: 'anthropic/claude-sonnet-4',
      auth: { kind: 'api-key', key_env: 'BUILD_ONLY' },
    },
    { kind: 'codex', model: 'openai/gpt-5.5', auth: { kind: 'api-key', key_env: 'BUILD_ONLY' } },
    {
      kind: 'opencode',
      model: 'deepseek/deepseek-flash',
      auth: { kind: 'api-key', key_env: 'BUILD_ONLY' },
    },
  ],
};

/** Build the agent runtime and one reviewer image per agent kind from the checkout's compiled runtime assets. */
export const buildLocalRuntimeImages = async (output: string) => {
  if (process.arch !== 'x64' && process.arch !== 'arm64') {
    throw new Error('The agent runtime bundle requires an amd64 or arm64 build tool.');
  }
  const platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
  if (!output || output.split('/').includes('..')) {
    throw new Error('Provide a fresh runtime bundle path without parent traversal.');
  }
  const destination = resolve(await realpath(process.cwd()), output);
  const parent = dirname(destination);
  if ((await realpath(parent)) !== parent) {
    throw new Error('The runtime bundle parent must be a canonical directory.');
  }
  if (lstatSync(destination, { throwIfNoEntry: false })) {
    throw new Error('The runtime bundle destination already exists. Use a fresh path.');
  }

  const work = await mkdtemp(join(parent, '.local-runtime-'));
  try {
    const { image, agentInstallations } = await runtimeImageRecipe(config);
    const installations = agentInstallations.map(({ id }) => id);
    const context = join(work, 'build');
    await mkdir(context, { mode: 0o700 });
    const runtime = await ensureRuntimeImage(config, context);
    if (
      runtime.image !== image ||
      runtime.platform !== platform ||
      JSON.stringify(runtime.agent_installations) !== JSON.stringify(installations)
    ) {
      throw new Error('Built runtime identity differs from the agent recipe.');
    }
    // The Cloud catalog carries one reviewer image per agent kind; reuse its recipe.
    const entries: { kind: 'agent' | 'judge'; installations: string[]; reference: string }[] = [
      { kind: 'agent', installations, reference: image },
    ];
    for (const reviewer of config.agents) {
      const { clientVersion, image: reference } = await reviewRuntimeRecipe(reviewer);
      await prepareReviewRuntime(reviewer);
      entries.push({
        kind: 'judge',
        installations: [`${reviewer.kind}@${clientVersion}`],
        reference,
      });
    }
    const recipe = createHash('sha256')
      .update(
        JSON.stringify({
          platform,
          references: entries.map((entry) => entry.reference),
          image_identity: 'oci-manifest-v1',
        }),
      )
      .digest('hex');
    const archives = join(work, 'runtime-images');
    await mkdir(archives, { mode: 0o700 });
    const images = [];
    for (const [index, entry] of entries.entries()) {
      const archivePath = join(work, `runtime-${String(index)}.tar.gz`);
      const { image_id, image_bytes, unpacked_bytes, bytes, sha256 } = await exportImage(
        entry.reference,
        archivePath,
      );
      const info = await lstat(archivePath);
      const hash = createHash('sha256');
      if (!info.isFile() || info.size !== bytes) {
        throw new Error('Runtime archive length differs from its export descriptor.');
      }
      // Bound the read to the validated descriptor even if the file grows.
      for await (const chunk of createReadStream(archivePath, { end: bytes - 1 })) {
        hash.update(objectChunkSchema.parse(chunk));
      }
      if (hash.digest('hex') !== sha256) {
        throw new Error('Runtime archive digest differs from its export descriptor.');
      }
      await rename(archivePath, join(archives, `${sha256}.tar.gz`));
      images.push({
        ...entry,
        image_id,
        image_bytes,
        unpacked_bytes,
        archive: { key: `runtime-images/objects/${sha256}.tar.gz`, bytes, sha256 },
      });
    }
    const catalog = runtimeImagesSchema.parse({
      schema_version: 1,
      platform,
      recipe_sha256: recipe,
      images,
    });
    const catalogPath = join(work, 'catalog.pending');
    await writeFile(catalogPath, JSON.stringify(catalog), { flag: 'wx', mode: 0o600 });

    // Reserve the destination exclusively, then make the catalog visible last.
    await mkdir(destination, { mode: 0o700 });
    try {
      await rename(archives, join(destination, 'runtime-images'));
      await rename(catalogPath, join(destination, 'runtime-images.json'));
    } catch (error) {
      await rm(destination, { recursive: true, force: true });
      throw error;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  const output = process.argv[2];
  if (!output || process.argv.length !== 3) {
    throw new Error(
      'From the checkout with MALM_EVAL_RUNTIME_DIR set to compiled runtime assets, run pnpm exec tsx infra/images/local-runtime-images.ts <fresh-output-path>.',
    );
  }
  await buildLocalRuntimeImages(output);
}
