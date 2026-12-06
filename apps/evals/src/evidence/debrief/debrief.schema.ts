import { z } from 'zod';

const text = z.string().regex(/\S/u);

export const interfaceUsageSchema = z
  .object({
    used: z
      .boolean()
      .describe('Whether the agent reports invoking the evaluated interface during the task.'),
    explanation: text.describe(
      'Why the agent used, bypassed or could not use the evaluated interface, including any fallback used alongside it and uncertainty about the cause.',
    ),
  })
  .strip();

export const frictionItemSchema = z
  .object({
    interaction: text.describe(
      'The command/tool and relevant non-sensitive arguments or an identifiable interaction. Never invent call IDs or evidence paths.',
    ),
    observation: text.describe('What actually happened during this interaction.'),
    impact: text.describe(
      'The experienced consequence, such as a retry, extra call, wrong assumption, workaround or unfinished task. No invented counts or hypothetical effects.',
    ),
    suggested_improvement: text
      .nullable()
      .describe('A concrete suggested change, or null if none.'),
  })
  .strip();

export const helpfulItemSchema = z
  .object({
    interaction: text.describe('The command, tool or interaction involved.'),
    observation: text.describe('What the agent observed working well.'),
    benefit: text.describe('How this helped complete the task.'),
  })
  .strip();

export const interfaceFeedbackSchema = z
  .object({
    interface_usage: interfaceUsageSchema.describe(
      'Agent-reported usage only; not verified execution evidence or a grading decision.',
    ),
    friction: z
      .array(frictionItemSchema)
      .describe('Task-specific difficulties reported by the agent. Empty when none were observed.'),
    helpful: z
      .array(helpfulItemSchema)
      .describe('Specific helpful aspects and why they helped. Empty when none were observed.'),
  })
  .strict()
  .describe('Informational interface experience feedback; never a grading decision.');
