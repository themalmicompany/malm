import { z } from 'zod';

/** One JSON line the Harbor launch server sends back for a run. */
export const harborLaunchFrameSchema = z.union([
  z.strictObject({ stdout: z.string() }),
  z.strictObject({ stderr: z.string() }),
  z.strictObject({ exit: z.number().nullable() }),
]);

export type HarborLaunchFrame = z.infer<typeof harborLaunchFrameSchema>;
