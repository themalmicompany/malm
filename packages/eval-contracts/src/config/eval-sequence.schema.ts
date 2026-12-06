import { z } from 'zod';
import { text } from './eval-source.schema.ts';

export const sequenceRequirementSchema = z
  .object({
    id: text,
    description: text.optional(),
    kind: z.literal('sequence'),
    steps: z
      .array(text)
      .min(2)
      .describe(
        'Distinct CLI, MCP or tool requirement IDs in expected order. Passing calls must complete before the next starts; unrelated calls and retries are allowed.',
      ),
  })
  .strict();

export const sequenceTargetSchema = z.object({
  id: z.string(),
  kind: z.string(),
  expect: z.record(z.string(), z.unknown()).optional(),
});
export type SequenceTarget = z.infer<typeof sequenceTargetSchema>;

export const validateCallSequence = (
  sequence: z.infer<typeof sequenceRequirementSchema>,
  requirements: readonly SequenceTarget[],
  context: z.RefinementCtx,
  index: number,
): void => {
  const seen = new Set<string>();
  sequence.steps.forEach((id, step) => {
    const target = requirements.find((entry) => entry.id === id);
    if (seen.has(id) || !target || !['cli', 'mcp', 'tool'].includes(target.kind)) {
      context.addIssue({
        code: 'custom',
        path: [index, 'steps', step],
        message: `Sequence step "${id}" must reference a distinct CLI, MCP or tool requirement in this scenario.`,
      });
    }
    const exitCode = target?.expect?.['exit_code'];
    const success = target?.expect?.['success'];
    if (
      (target?.kind === 'cli' && typeof exitCode === 'number' && exitCode !== 0) ||
      ((target?.kind === 'mcp' || target?.kind === 'tool') && success === false)
    ) {
      context.addIssue({
        code: 'custom',
        path: [index, 'steps', step],
        message: `Sequence step "${id}" must expect a successful call, not a nonzero exit or tool error.`,
      });
    }
    seen.add(id);
  });
};
