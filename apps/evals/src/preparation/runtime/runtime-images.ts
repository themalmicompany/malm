import { readFile } from 'node:fs/promises';
import { parseJson } from '@malm/contracts';
import { runtimeImagesSchema, type RuntimeImage } from '@malm/eval-contracts';
import { evaluationRuntimeFile } from '../../runtime-file.ts';
import { executePreparationDocker } from '../docker/runner.ts';

export const imageExists = async (image: string): Promise<boolean> => {
  const result = await executePreparationDocker([
    'image',
    'ls',
    '--quiet',
    '--filter',
    `reference=${image}`,
  ]);
  return result.stdout.trim().length > 0;
};

/** Read the catalog sealed into this worker release, never a mutable registry tag. */
export const readRuntimeImages = async () => {
  const bytes = await readFile(evaluationRuntimeFile('preparation/runtime/runtime-images.json'));
  if (bytes.length > 1024 ** 2) {
    throw new Error('The release runtime catalog exceeds its metadata allowance.');
  }
  const catalog = runtimeImagesSchema.parse(parseJson(bytes.toString('utf8')));
  const platform = `linux/${process.arch === 'arm64' ? 'arm64' : 'amd64'}`;
  if (catalog.platform !== platform) {
    throw new Error('The release runtime catalog does not support this worker architecture.');
  }
  return catalog;
};

/** Select the smallest supported runtime containing every requested pinned client. */
export const selectRuntimeImage = (
  images: readonly RuntimeImage[],
  kind: RuntimeImage['kind'],
  installations: readonly string[],
) => {
  const image = images
    .filter(
      (entry) =>
        entry.kind === kind && installations.every((id) => entry.installations.includes(id)),
    )
    .toSorted((left, right) => left.installations.length - right.installations.length)[0];
  if (!image) {
    throw new Error(
      `The release has no ${kind} runtime for ${installations.join(', ')}. Deploy a matching runtime catalog before accepting evaluations.`,
    );
  }
  return image;
};

/** Require the exact loaded image; hosted preparation cannot rebuild platform runtimes. */
export const requireRuntimeImage = async (image: RuntimeImage) => {
  const inspected = await executePreparationDocker([
    'image',
    'inspect',
    '--format',
    '{{.Id}}',
    image.image_id,
  ]);
  if (inspected.stdout.trim() !== image.image_id) {
    throw new Error(
      `Runtime ${image.reference} is missing or changed. Restore the exact release image before accepting evaluations.`,
    );
  }
};
