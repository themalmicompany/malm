import { z } from 'zod';
import type { CheckFinding, EvalRequirement, ValueMatcher } from '@malm/eval-contracts';

export const callCountRequirementSchema =
  z.custom<Extract<EvalRequirement, { kind: 'call-limit' }>>();
export type CallCountRequirement = z.infer<typeof callCountRequirementSchema>;

export const responseRequirementSchema =
  z.custom<Extract<EvalRequirement, { kind: 'cli' | 'mcp' | 'tool' }>>();
export type ResponseRequirement = z.infer<typeof responseRequirementSchema>;

export const valueMatcherSchema = z.custom<ValueMatcher>();
export type ValueMatcherShape = z.infer<typeof valueMatcherSchema>;

export const resolvedFieldSchema = z.custom<
  | { status: 'known'; value: CheckFinding['observation']; evidence: CheckFinding['evidence'] }
  | { status: 'unknown'; reason: string; evidence: CheckFinding['evidence'] }
>();
export type ResolvedField = z.infer<typeof resolvedFieldSchema>;

export const comparisonSchema = z.object({
  verdict: z.enum(['pass', 'fail', 'ungradable']),
  explanation: z.string(),
  evidence: z.custom<CheckFinding['evidence']>(),
});
export type Comparison = z.infer<typeof comparisonSchema>;

export const scenarioResultSchema = z.enum([
  'passed',
  'failed',
  'ungradable',
  'error',
  'not_graded',
]);
export type ScenarioResult = z.infer<typeof scenarioResultSchema>;
