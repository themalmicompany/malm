import { z } from 'zod';

export const claudeShellArgumentsSchema = z.object({ command: z.string() });
export const claudeShellResultSchema = z.object({
  stdout: z.string(),
  stderr: z.string().optional(),
  exitCode: z.number().int().optional(),
  exit_code: z.number().int().optional(),
  interrupted: z.boolean().optional(),
});
export const claudeTextContentSchema = z.union([
  z.string(),
  z.array(z.object({ type: z.literal('text'), text: z.string() })),
]);
export const claudeResultBlockSchema = z.object({
  type: z.literal('tool_result'),
  tool_use_id: z.string(),
  content: z.json(),
  is_error: z.boolean().optional(),
});
export const claudeUserEventSchema = z.object({
  type: z.literal('user'),
  message: z.object({ content: z.array(z.json()) }),
});
