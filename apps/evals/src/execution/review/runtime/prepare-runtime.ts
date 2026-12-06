import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvalAgent } from '@malm/eval-contracts';
import { codexVersion } from '../../../agents/codex/installation.ts';
import { claudeVersion } from '../../../agents/claude/installation.ts';
import { opencodeVersion } from '../../../agents/opencode/installation.ts';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import type { PreparationOptions } from '../../../preparation/prepare.schema.ts';
import {
  withPreparationDocker,
  currentPreparationDocker,
} from '../../../preparation/docker/context.ts';
import { executePreparationDocker as execute } from '../../../preparation/docker/runner.ts';
import { reviewRuntimeSchema } from '../review-runtime.schema.ts';
import {
  readRuntimeImages,
  requireRuntimeImage,
  selectRuntimeImage,
} from '../../../preparation/runtime/runtime-images.ts';

/** Prepare a pinned reviewer image without using candidate images, services or credentials. */
export const prepareReviewRuntime = (
  reviewer: EvalAgent,
  signal?: AbortSignal,
  preparation?: PreparationOptions,
  cachedOnly = false,
) => {
  const active = currentPreparationDocker();
  const owned = preparation ?? active?.preparation;
  return active
    ? prepareRuntime(reviewer, signal, owned, cachedOnly)
    : withPreparationDocker(preparation, () => prepareRuntime(reviewer, signal, owned, cachedOnly));
};

/** One recipe identity shared by CI publication and hosted reviewer selection. */
export const reviewRuntimeRecipe = async (reviewer: EvalAgent) => {
  const clientVersion =
    reviewer.kind === 'codex'
      ? codexVersion
      : reviewer.kind === 'claude'
        ? claudeVersion
        : opencodeVersion;
  const clientPackage =
    reviewer.kind === 'codex'
      ? `@openai/codex@${clientVersion}`
      : reviewer.kind === 'claude'
        ? `@anthropic-ai/claude-code@${clientVersion}`
        : `opencode-ai@${clientVersion}`;
  const files = [
    'runtime/review.Dockerfile',
    'review-adapter.py',
    'runtime/model-proxy.py',
    'backends/opencode_backend.py',
  ];
  const contents = await Promise.all(
    files.map((file) => readFile(evaluationRuntimeFile(`execution/review/${file}`))),
  );
  const hash = createHash('sha256').update(process.arch).update(clientPackage);
  contents.forEach((content) => hash.update(content));
  const image = `malm-judge:${hash.digest('hex')}`;
  return { clientVersion, clientPackage, files, image };
};

const prepareRuntime = async (
  reviewer: EvalAgent,
  signal: AbortSignal | undefined,
  preparation: PreparationOptions | undefined,
  cachedOnly: boolean,
) => {
  signal?.throwIfAborted();
  const {
    clientVersion,
    clientPackage,
    files,
    image: recipeImage,
  } = await reviewRuntimeRecipe(reviewer);
  let image = recipeImage;
  if (preparation || cachedOnly) {
    const catalog = await readRuntimeImages();
    const selected = selectRuntimeImage(catalog.images, 'judge', [
      `${reviewer.kind}@${clientVersion}`,
    ]);
    if (selected.reference !== image) {
      throw new Error('The reviewer runtime catalog differs from this release’s pinned recipe.');
    }
    await requireRuntimeImage(selected);
    image = selected.image_id;
  }
  const exists = await execute(['image', 'inspect', '--format', '{{.Id}}', image]).then(
    () => true,
    () => false,
  );
  if (!exists) {
    if (cachedOnly || preparation) {
      throw new Error(
        'The pinned reviewer runtime is unavailable. Restore the CI-built image for this release before accepting evaluations.',
      );
    }
    signal?.throwIfAborted();
    const directory = await mkdtemp(join(tmpdir(), 'malm-review-build-'));
    try {
      await Promise.all(
        files.map((file) =>
          copyFile(
            evaluationRuntimeFile(`execution/review/${file}`),
            join(directory, file.split('/').at(-1) ?? file),
          ),
        ),
      );
      await execute(
        [
          'build',
          '--tag',
          image,
          '--file',
          join(directory, 'review.Dockerfile'),
          '--build-arg',
          `PACKAGE=${clientPackage}`,
          directory,
        ],
        {
          maxBuffer: 4 * 1024 * 1024,
          signal: AbortSignal.any([AbortSignal.timeout(600000), ...(signal ? [signal] : [])]),
        },
      );
    } catch (error) {
      throw new Error(
        `The pinned review image could not be built: ${error instanceof Error ? error.message : 'Docker build failed'}`,
        { cause: error },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  signal?.throwIfAborted();
  const inspected = await execute(['image', 'inspect', '--format', '{{.Id}}', image]);
  const version = cachedOnly
    ? null
    : await execute([
        'run',
        '--rm',
        '--network',
        'none',
        '--user',
        '1000:1000',
        '--env',
        'HOME=/home/malm',
        image,
        reviewer.kind,
        '--version',
      ]);
  if (version && !version.stdout.includes(clientVersion)) {
    throw new Error('The reviewer image contains a different coding-client version.');
  }
  return reviewRuntimeSchema.parse({
    image_id: inspected.stdout.trim(),
    client_version: clientVersion,
    rewardkit_version: '0.2.3',
  });
};
