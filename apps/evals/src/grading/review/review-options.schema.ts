import { z } from 'zod';
import type { EvalConfig } from '@malm/eval-contracts';

export const reviewSelectionOptionsSchema = z.custom<{
  trials?: string[];
  expectation?: string;
  codingAgent?: string;
  model?: string;
  config?: EvalConfig;
}>();
export type ReviewSelectionOptions = z.infer<typeof reviewSelectionOptionsSchema>;

export const reviewerChoiceSchema = z.custom<{
  reviewer: EvalConfig['agents'][number];
  source: 'default' | 'explicit' | 'task-model';
  reasoning_effort: 'high' | null;
}>();
export type ReviewerChoice = z.infer<typeof reviewerChoiceSchema>;
