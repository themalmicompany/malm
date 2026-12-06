import { z } from 'zod';
import { scratchMountSchema } from '@malm/eval-contracts';
export {
  scratchIntentSchema,
  scratchIssuedSchema,
  scratchActiveSchema,
  scratchClosedSchema,
  scratchRemovedSchema,
  scratchAbsentSchema,
} from '@malm/eval-contracts';
export const scratchUnitSchema = z.object({
  LoadState: z.string(),
  ActiveState: z.string(),
  Description: z.string(),
  InvocationID: z.string(),
  MainPID: z.string(),
  ControlGroup: z.string(),
  MemoryMax: z.string(),
  MemorySwapMax: z.string(),
  TasksMax: z.string(),
  NoNewPrivileges: z.string(),
  CapabilityBoundingSet: z.string(),
  Type: z.string(),
  Restart: z.string(),
});
export const scratchMountReplySchema = z.object({
  filesystems: z.array(scratchMountSchema).length(1),
});
export const kernelDiskDirectorySchema = z
  .string()
  .regex(
    /^\/var\/lib\/malm\/work\/orgs\/[a-f0-9-]{36}\/evaluations\/[a-f0-9-]{36}\/executions\/[a-f0-9-]{36}\/supervisor\/preparations\/[1-9][0-9]*-[a-f0-9-]{36}\.containers\/[a-f0-9-]{36}$/u,
  );
export const loopDevicesSchema = z.object({
  loopdevices: z.array(z.object({ name: z.string(), 'back-file': z.string() })),
});
