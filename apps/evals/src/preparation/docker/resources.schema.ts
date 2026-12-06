import { z } from 'zod';
export {
  preparationResourceIntentSchema,
  preparationResourceActiveSchema,
  preparationResourceCreateIssuedSchema,
  preparationResourceStopIntentSchema,
  preparationResourceStoppedSchema,
} from '@malm/eval-contracts';

export const preparationSliceStateSchema = z.object({
  LoadState: z.string(),
  ActiveState: z.string(),
  Description: z.string(),
  ActiveEnterTimestampMonotonic: z.string(),
  ControlGroup: z.string(),
  MemoryMax: z.string(),
  MemorySwapMax: z.string(),
  CPUQuotaPerSecUSec: z.string(),
  TasksMax: z.string(),
});
