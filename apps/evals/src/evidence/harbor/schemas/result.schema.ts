import { z } from 'zod';

const timing = z.object({ started_at: z.string(), finished_at: z.string().nullable() });
const exception = z.object({
  exception_type: z.string(),
  exception_message: z.string().optional(),
});
const metrics = z
  .object({
    n_input_tokens: z.number().nullable().optional(),
    n_output_tokens: z.number().nullable().optional(),
    n_cache_tokens: z.number().nullable().optional(),
    cost_usd: z.number().nullable().optional(),
  })
  .describe(
    'Source measurements; resumed-session usage may be cumulative. Do not sum steps blindly.',
  );

export const harborResultSchema = z
  .object({
    id: z.string(),
    trial_name: z.string(),
    started_at: z.string(),
    finished_at: z.string().nullable(),
    exception_info: exception.nullable(),
    environment_setup: timing.nullable().optional(),
    agent_setup: timing.nullable().optional(),
    step_results: z
      .array(
        z.object({
          step_name: z.string(),
          exception_info: exception.nullable(),
          agent_execution: timing.nullable(),
          agent_result: metrics.nullable(),
        }),
      )
      .nullable(),
  })
  .describe(
    'Consumed Harbor multi-step result fields. Additional Harbor fields are ignored; the original file is retained.',
  );

export type HarborResult = z.infer<typeof harborResultSchema>;
