import { canonicalJson, toJsonValue } from '@malm/contracts';
import { workerScopeSchema } from '@malm/eval-contracts';
import type { PreparationOptions } from '../prepare.schema.ts';

export const preparationSliceName = (
  scope: Pick<PreparationOptions['owner'], 'execution_id' | 'owner_epoch'>,
) => {
  const id = workerScopeSchema.shape.execution_id.parse(scope.execution_id);
  const epoch = workerScopeSchema.shape.owner_epoch.parse(scope.owner_epoch);
  return `malmprep${id.replaceAll('-', '')}e${String(epoch)}.slice`;
};

export const preparationSliceDescription = (preparation: PreparationOptions) =>
  `Malm preparation ${canonicalJson(toJsonValue(preparation)).hash}`;

// Node and Docker clients share the parent budget with each preparation container.
export const preparationContainerMemory = (memoryMiB: number) =>
  Math.max(Math.floor(memoryMiB / 2), memoryMiB - 512) * 1024 ** 2;
