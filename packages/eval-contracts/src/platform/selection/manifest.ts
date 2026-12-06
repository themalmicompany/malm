import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { EvalConfig } from '../../config/eval-config.schema.ts';
import { trialAt, trialMatrixSize, trialOrdinal } from '../../execution/enumerate-trials.ts';
import { trialSelectionManifestSchema, type TrialSelectionManifest } from './manifest.schema.ts';

/** The frozen configuration plus these ordinals define the complete selection without expansion. */
export const sealTrialSelection = (config: EvalConfig, selected?: string[]) => {
  const ordinals = selected
    ?.map((id) => {
      const ordinal = trialOrdinal(config, id);
      if (ordinal === undefined) {
        throw new RangeError('Select unique trials from the saved evaluation.');
      }
      return ordinal;
    })
    .sort((left, right) => left - right);
  const definition = {
    protocol: 'trial_selection_v1' as const,
    config_sha256: canonicalJson(toJsonValue(config)).hash,
    matrix_size: trialMatrixSize(config),
    count: ordinals?.length ?? trialMatrixSize(config),
    ...(ordinals ? { ordinals } : {}),
  };
  return trialSelectionManifestSchema.parse({
    ...definition,
    sha256: canonicalJson(toJsonValue(definition)).hash,
  });
};

export const trialSelectionIncludes = (
  manifest: TrialSelectionManifest,
  config: EvalConfig,
  id: string,
) => {
  const ordinal = trialOrdinal(config, id);
  return ordinal !== undefined && (!manifest.ordinals || manifest.ordinals.includes(ordinal));
};

/** Expand one bounded slice; callers commit its cursor together with the trial rows. */
export const trialSelectionBatch = (
  executionId: string,
  config: EvalConfig,
  manifest: TrialSelectionManifest,
  offset: number,
  limit: number,
) => {
  const frozen = trialSelectionManifestSchema.parse(manifest);
  if (
    frozen.config_sha256 !== canonicalJson(toJsonValue(config)).hash ||
    frozen.matrix_size !== trialMatrixSize(config) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > frozen.count ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 250
  ) {
    throw new RangeError(
      'Selection configuration or batch cursor differs from its frozen manifest.',
    );
  }
  return Array.from({ length: Math.min(limit, frozen.count - offset) }, (_unused, index) => {
    const ordinal = frozen.ordinals ? frozen.ordinals[offset + index] : offset + index;
    if (ordinal === undefined) {
      throw new RangeError('Selection ordinal is unavailable.');
    }
    return trialAt(executionId, config, ordinal);
  });
};
