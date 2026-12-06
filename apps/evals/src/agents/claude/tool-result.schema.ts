import { z } from 'zod';

/** Native Claude result metadata that Harbor retains alongside its formatted output. */
export const claudeToolResultSchema = z.object({
  tool_result_is_error: z.boolean().optional(),
  tool_result_metadata: z
    .object({
      tool_use_result: z.json().optional(),
      raw_tool_result: z
        .object({ content: z.json().optional(), is_error: z.boolean().optional() })
        .optional(),
    })
    .optional(),
});
