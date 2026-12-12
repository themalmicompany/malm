import { z } from 'zod';
import {
  mtestEvalConfigSchema,
  preparedEvalCandidateSchema,
  trialSelectionSchema,
  executionResourcesSchema,
  trialSelectionManifestSchema,
  inputReferenceSchema,
  controllerPreparedImageSchema,
  workRequestSchema,
} from '@malm/eval-contracts';
import type { ExecutionPlan } from '@malm/eval-contracts';

export const controllerWorkRowSchema = z.object({
  evaluation_id: z.uuid(),
  input_manifest: inputReferenceSchema,
  prepared_image: controllerPreparedImageSchema.nullable(),
  config: mtestEvalConfigSchema,
  candidate: preparedEvalCandidateSchema,
  selection: z.array(trialSelectionSchema),
  selection_manifest: trialSelectionManifestSchema.nullable(),
  plan_auth: z.boolean().nullable(),
  chatgpt_plan: z.boolean().nullable(),
  resources: executionResourcesSchema,
  work_request: workRequestSchema,
});

/** The plans an execution runs on; each agent uses its own plan when listed, otherwise its key. */
export const executionPlans = (
  work: Pick<z.infer<typeof controllerWorkRowSchema>, 'plan_auth' | 'chatgpt_plan'>,
): ExecutionPlan[] => [
  ...(work.plan_auth === true ? (['claude-plan'] as const) : []),
  ...(work.chatgpt_plan === true ? (['chatgpt-plan'] as const) : []),
];
