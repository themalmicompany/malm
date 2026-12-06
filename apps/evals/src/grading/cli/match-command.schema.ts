import { z } from 'zod';
import type { EvalRequirement } from '@malm/eval-contracts';

export const cliMatchSchema = z.custom<Extract<EvalRequirement, { kind: 'cli' }>['match']>();
export type CliMatch = z.infer<typeof cliMatchSchema>;

export const cliMatchAlternativeSchema = z.custom<CliMatch['any_of'][number]>();
export type CliMatchAlternative = z.infer<typeof cliMatchAlternativeSchema>;

export const commandMatchDifferenceSchema = z.object({
  kind: z.enum(['prefix', 'flag', 'option']),
  expected: z.string(),
  observed: z.string().nullable(),
  explanation: z.string(),
});
export type CommandMatchDifference = z.infer<typeof commandMatchDifferenceSchema>;

export const commandMatchComparisonSchema = z.object({
  matched: z.boolean(),
  alternative: z.number().int().nonnegative(),
  differences: z.array(commandMatchDifferenceSchema),
});
export type CommandMatchComparison = z.infer<typeof commandMatchComparisonSchema>;
