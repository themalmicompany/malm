import { z } from 'zod';

export const cliInvocationSchema = z
  .object({
    id: z.uuid(),
    command: z.array(z.string()).min(1),
    cwd: z.string(),
    started_at: z.iso.datetime(),
    ordering: z
      .object({
        started: z.number().int().nonnegative(),
        completed: z.number().int().nonnegative().nullable(),
      })
      .strict()
      .refine(
        (value) => value.completed === null || value.completed >= value.started,
        'Recorder completion must not precede its monotonic start.',
      )
      .optional(),
    pid: z.number().int().positive().nullable(),
    finished_at: z.iso.datetime().nullable(),
    exit_code: z.number().int().nullable(),
    signal: z.string().nullable(),
    error: z.string().nullable(),
  })
  .strict();
