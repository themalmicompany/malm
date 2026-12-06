import { z } from 'zod';
import {
  analysisFactSchema,
  analysisEvidenceSchema,
  evaluationResultsArtifactSchema,
  evaluationTraceArtifactSchema,
  analysisMeasurementSchema,
  savedAnalysisSchema,
} from '@malm/eval-contracts';
import { scenarioResultSchema } from '../../../grading/shared/types/grading-types.schema.ts';

export const analysisTrialSchema = z.object({
  trial_id: z.string(),
  execution_id: z.string(),
  scenario_id: z.string(),
  result: scenarioResultSchema,
});
export type AnalysisTrial = z.infer<typeof analysisTrialSchema>;
const sourceTrial = evaluationResultsArtifactSchema.shape.execution.shape.trials.element;
const sourceReview = sourceTrial.shape.reviews.element;
const historicalReview = sourceReview
  .omit({ attribution: true, judgment: true })
  .extend({ attribution: z.literal('agent_self_review') });
const sourceAgent =
  evaluationResultsArtifactSchema.shape.execution.shape.coding_agents.element.extend({
    auth_method: z.enum(['api-key', 'chatgpt-plan', 'claude-plan', 'subscription']),
  });
export const analysisSourceSchema = evaluationResultsArtifactSchema.shape.execution
  .omit({ analysis: true, takeaway: true })
  .extend({
    coding_agents: z.array(sourceAgent),
    trials: z.array(
      sourceTrial.extend({
        attempt: z.number().int().positive().nullable(),
        auth_method: sourceAgent.shape.auth_method,
        reviews: z.array(z.union([sourceReview, historicalReview])),
      }),
    ),
  })
  .strip();
const historicalSource = analysisSourceSchema.omit({ execution_id: true }).extend({
  run_id: z.string(),
  trials: z.array(
    analysisSourceSchema.shape.trials.element.extend({
      attempt: z.number().int().positive().nullable().default(null),
    }),
  ),
});
export const analysisBundleSchema = z.union([
  z.object({
    schema_version: z.literal('0.4.0'),
    evaluation_id: z.string(),
    execution: analysisSourceSchema,
  }),
  z
    .object({
      schema_version: z.enum(['0.2.0', '0.3.0']),
      evaluation_id: z.string(),
      run: historicalSource,
    })
    .transform(({ run: historicalExecution, ...artifact }) => {
      const { run_id, ...source } = historicalExecution;
      return { ...artifact, execution: { ...source, execution_id: run_id } };
    }),
]);
export const analysisTraceSchema = z.union([
  evaluationTraceArtifactSchema.extend({
    schema_version: z.enum(['0.1.0', '0.2.0']),
    attempt: z.number().int().positive().nullable(),
  }),
  evaluationTraceArtifactSchema
    .omit({ execution_id: true, attempt: true, schema_version: true })
    .extend({ schema_version: z.literal('0.1.0'), run_id: z.string() })
    .transform(({ run_id, ...trace }) => ({ ...trace, execution_id: run_id, attempt: null })),
]);
export const analysisObservationSchema = z
  .object({
    trial_id: z.string(),
    source_trial_id: z.string(),
    source_attempt: z.number().int().positive().nullable().default(null),
    execution_id: z.string(),
    run_label: z.string(),
    scenario_id: z.string(),
    result: scenarioResultSchema,
    duration_seconds: z.number().nonnegative().nullable(),
    trace: analysisTraceSchema.nullable(),
    evidence_ids: z.array(z.string()),
  })
  .strict();
export type AnalysisObservation = z.infer<typeof analysisObservationSchema>;
export const analysisPacketSchema = z
  .object({
    evaluation_id: z.string(),
    execution_id: z.string(),
    source_sha256: z.string(),
    trial_ids: z.array(z.string()),
    source: analysisSourceSchema,
    criteria: z.array(
      z
        .object({
          trial_id: z.string(),
          requirements: z.array(z.json()),
          expectations: z.array(z.json()),
        })
        .strict(),
    ),
    facts: z.array(analysisFactSchema),
    evidence: z.array(analysisEvidenceSchema),
    omissions: z.array(z.string()),
    observations: z.array(analysisObservationSchema),
    measurements: z.array(analysisMeasurementSchema),
    sources: savedAnalysisSchema.shape.sources.unwrap(),
  })
  .strict();
