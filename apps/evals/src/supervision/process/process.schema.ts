import { z } from 'zod';
import { supervisorIdentitySchema } from '@malm/eval-contracts';
export {
  unitSchema,
  scopedLaunchIntentSchema,
  scopedLauncherSchema,
  scopedAuthorizationSchema,
  scopedLaunchOutcomeSchema,
} from '@malm/eval-contracts';
export const managerScopeSchema = z.object({
  LoadState: z.enum(['loaded', 'not-found']),
  ActiveState: z.enum(['active', 'inactive', 'failed', 'activating', 'deactivating']),
  ControlGroup: z.string(),
});
export const processLifecycleSchema = z.object({
  bytes: z.number().nonnegative(),
  code: z.number().int().nullable(),
  reason: z.string(),
  exited: z.boolean(),
  closed: z.boolean(),
  launch: supervisorIdentitySchema.nullable(),
});
