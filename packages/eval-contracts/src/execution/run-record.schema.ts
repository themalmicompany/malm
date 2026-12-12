import { z } from 'zod';
import { trialIdentitySchema } from './trial-record.schema.ts';
import { evalAuthMethodSchema } from '../config/eval-agent.schema.ts';
import { executionPlanSchema } from '../platform/execution.schema.ts';
import { evalConfigSchema, mtestEvalConfigSchema } from '../config/eval-config.schema.ts';
import { preparedEvalCandidateSchema } from '../preparation/prepared-eval-candidate.schema.ts';
import { gradingPolicySchema } from '../results/grading-policy.schema.ts';
import { trialForId } from './enumerate-trials.ts';

// One evaluation execution, retaining the configuration and candidate used by its trials.
export const reviewerConfigurationSchema = z
  .object({
    agents: evalConfigSchema.shape.agents,
    env: evalConfigSchema.shape.env,
  })
  .strict();
export type ReviewerConfiguration = z.infer<typeof reviewerConfigurationSchema>;

export const runErrorSchema = z
  .object({
    code: z.string().startsWith('EVAL_'),
    stage: z.enum(['readiness', 'initialization', 'task-preparation', 'execution', 'finalization']),
    message: z.string().min(1),
    hint: z.string().min(1),
    context: z
      .object({
        execution_id: z.string().optional(),
        trial_id: z.string().optional(),
        path: z.string().optional(),
        system_code: z.string().optional(),
        detail: z.string().max(512).optional(),
        environment_variables: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const runRecordSchema = z
  .object({
    schema_version: z.literal('0.2.0').default('0.2.0'),
    execution_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u),
    evaluation_id: z.string().min(1),
    status: z.enum(['running', 'completed', 'failed', 'cancelled']),
    created_at: z.iso.datetime(),
    finished_at: z.iso.datetime().optional(),
    config: mtestEvalConfigSchema,
    auth_method: evalAuthMethodSchema
      .optional()
      .describe(
        "Plan evidence used for interruption classification. Results derive each agent's own credential from plans.",
      ),
    plans: z
      .array(executionPlanSchema)
      .optional()
      .describe(
        'Plans this execution ran on; each plan applies to its own agent kind. Agents whose plan is absent used a provider key.',
      ),
    reviewer_config: reviewerConfigurationSchema.optional(),
    grading_policy: gradingPolicySchema,
    candidate: preparedEvalCandidateSchema,
    trials: z.array(trialIdentitySchema).min(1).optional(),
    selected_trial_ids: z.array(z.string()).min(1).optional(),
    redaction_sha256: z.array(z.string().regex(/^[a-f0-9]{64}$/u)).optional(),
    harbor_directory: z
      .string()
      .min(1)
      .describe('Harbor evidence root for this run, not the execution working directory.'),
    failure: runErrorSchema.optional(),
    finalization_errors: z.array(runErrorSchema).optional(),
    grading_errors: z.array(z.string()).optional(),
  })
  .strict()
  .superRefine((record, context) => {
    const ids = new Set<string>();
    if (record.selected_trial_ids) {
      const available = record.trials && new Set(record.trials.map((trial) => trial.trial_id));
      if (
        new Set(record.selected_trial_ids).size !== record.selected_trial_ids.length ||
        record.selected_trial_ids.some((id) =>
          available ? !available.has(id) : !trialForId(record.execution_id, record.config, id),
        )
      ) {
        context.addIssue({
          code: 'custom',
          path: ['selected_trial_ids'],
          message: 'Selected trials must belong to the frozen execution matrix.',
        });
      }
    }
    record.trials?.forEach((trial, index) => {
      const expected = trialForId(record.execution_id, record.config, trial.trial_id);
      if (
        !expected ||
        expected.scenario_id !== trial.scenario_id ||
        expected.coding_agent_index !== trial.coding_agent_index ||
        expected.repetition !== trial.repetition ||
        ids.has(trial.trial_id)
      ) {
        context.addIssue({
          code: 'custom',
          path: ['trials', index],
          message:
            'Trial identities must be unique and match the saved scenario, agent and repetition.',
        });
      }
      ids.add(trial.trial_id);
    });
  });

export type EvalRunRecord = z.infer<typeof runRecordSchema>;
export type RunError = z.infer<typeof runErrorSchema>;
