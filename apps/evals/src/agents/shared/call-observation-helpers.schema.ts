import { z } from 'zod';
import {
  cliObservationSchema,
  mcpObservationSchema,
  shellSubmissionSchema,
  nativeToolObservationSchema,
} from '../../evidence/observations.schema.ts';
import type { readHarborTrajectory } from '../../evidence/harbor/read-harbor-evidence.ts';

export const callObservationsSchema = z.object({
  shell: z.array(shellSubmissionSchema),
  cli: z.array(cliObservationSchema),
  mcp: z.array(mcpObservationSchema),
  native_tools: z.array(nativeToolObservationSchema).optional(),
  call_coverage: z.enum(['complete', 'partial', 'unavailable']),
  limitations: z.array(z.string()),
});
export type CallObservations = z.infer<typeof callObservationsSchema>;

export const taskTrajectorySchema =
  z.custom<Extract<Awaited<ReturnType<typeof readHarborTrajectory>>, { status: 'available' }>>();
export type TaskTrajectory = z.infer<typeof taskTrajectorySchema>;

export const recordedOutputSchema = z.json();

export const failedMcpBatchSchema = z.object({
  results: z
    .array(
      z.object({
        kind: z.literal('failed'),
        status: z.int().min(400).max(599),
        name: z.string().min(1),
        reasons: z.array(z.string()),
      }),
    )
    .min(1),
});
