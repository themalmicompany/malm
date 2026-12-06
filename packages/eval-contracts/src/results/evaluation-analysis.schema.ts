import { z } from 'zod';
import { sha256Schema } from '../platform/inputs.schema.ts';

const id = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-zA-Z0-9_-]+$/u);
const short = z.string().trim().min(1).max(240);
const sha = sha256Schema;
export const analysisPatternSchema = z
  .object({
    id,
    field: z.enum(['tool_name', 'tool_input', 'tool_output']),
    match: z.string().min(2).max(160),
    execution_ids: z.array(id).min(1).optional(),
    scenario_ids: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict();
export const analysisMeasurementSchema = z
  .object({
    id,
    pattern_id: id.optional(),
    kind: z.enum(['pattern', 'tool_calls', 'duration_seconds']),
    label: z.string().min(1),
    execution_id: id,
    run_label: z.string().min(1),
    scenario_id: z.string().optional(),
    value: z.number().nonnegative().nullable(),
    sample_size: z.number().int().nonnegative(),
    total_trials: z.number().int().nonnegative(),
    complete_trials: z.number().int().nonnegative(),
    partial_trials: z.number().int().nonnegative(),
    missing_trials: z.number().int().nonnegative(),
    matched_trial_ids: z.array(id),
  })
  .strict();
export const analysisFactSchema = z
  .object({
    id,
    label: z.string().min(1),
    trial_ids: z.array(id).min(1),
    outcome: z.enum(['passed', 'failed', 'ungradable', 'error', 'not_graded']),
    count: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    graded: z.number().int().nonnegative(),
  })
  .strict();
export const analysisEvidenceSchema = z
  .object({
    id,
    trial_id: id,
    grade_id: z.string().nullable(),
    origin: z
      .object({
        org_id: z.uuid(),
        evaluation_id: z.uuid(),
        execution_id: z.uuid(),
        parent_request_id: z.uuid(),
        request_id: z.uuid(),
        trial_id: z.string().min(1),
        attempt: z.number().int().positive(),
        checkpoint_sha256: sha,
        grading_checkpoint_sha256: sha.nullable(),
      })
      .strict()
      .optional(),
    kind: z.enum(['check', 'review', 'feedback', 'trace', 'result', 'artifact']),
    support: z.enum(['recorded_result', 'interaction', 'agent_reported']),
    locator: z.string().min(1),
    source_sha256: sha,
    excerpt: z.string().max(4000),
    truncated: z.boolean(),
  })
  .strict();
export const analystOutputSchema = z
  .object({
    findings: z.array(
      z
        .object({
          id,
          title: z.string().trim().min(1).max(80),
          observation: short,
          significance: short,
          support: z.enum(['recorded_result', 'interaction', 'agent_reported']),
          attribution: z.enum([
            'interface',
            'agent_workflow',
            'runtime_provider',
            'evaluation_setup',
            'unknown',
          ]),
          trial_ids: z.array(id).min(1),
          evidence_ids: z.array(id).min(1),
          fact_ids: z.array(id),
          pattern_ids: z.array(id).optional(),
          measurement_ids: z.array(id).optional(),
          limitations: z.array(short),
        })
        .strict(),
    ),
    recommendations: z.array(
      z
        .object({
          id,
          title: z.string().trim().min(1).max(80),
          finding_ids: z.array(id).min(1),
          kind: z.enum([
            'product_experiment',
            'test_adjustment',
            'workflow_correction',
            'investigation',
          ]),
          proposed_change: short,
          rationale: short,
          validation: short,
        })
        .strict(),
    ),
    patterns: z.array(analysisPatternSchema).optional(),
  })
  .strict();
export const analystResponseSchema = analystOutputSchema.extend({
  findings: z.array(
    analystOutputSchema.shape.findings.element.extend({
      fact_ids: z.array(id).max(0),
      trial_ids: z.array(id).max(0),
    }),
  ),
  recommendations: z.array(
    analystOutputSchema.shape.recommendations.element.extend({
      finding_ids: z.array(id).length(1),
    }),
  ),
});
export const analysisReviewerSchema = z
  .object({
    coding_agent: z.enum(['codex', 'claude', 'opencode']),
    model: z.string().min(1),
    reasoning_effort: z.enum(['high']).nullable().optional(),
  })
  .strict();
export const savedAnalysisSchema = z
  .object({
    analysis_id: z.uuid(),
    source_sha256: sha,
    settings_sha256: sha,
    generated_at: z.iso.datetime(),
    finished_at: z.iso.datetime().nullable().optional(),
    duration_seconds: z.number().nonnegative().nullable().optional(),
    reviewer: analysisReviewerSchema,
    status: z.enum(['running', 'completed', 'error', 'cancelled', 'recovery_required']),
    message: z.string().nullable(),
    usage: z.record(z.string(), z.json()),
    facts: z.array(analysisFactSchema),
    measurements: z.array(analysisMeasurementSchema).optional(),
    sources: z
      .array(
        z
          .object({
            execution_id: id,
            evaluation_id: z.string(),
            interface: z.string(),
            candidate: z.string(),
            source_sha256: sha,
            grading_policy: z.string(),
          })
          .strict(),
      )
      .optional(),
    evidence: z.array(analysisEvidenceSchema),
    output: analystOutputSchema.nullable(),
  })
  .strict();
export const evaluationAnalysisSchema = z
  .object({
    status: z.enum(['ready', 'unavailable', 'failed', 'stale']),
    reason: z.string().nullable(),
    result: savedAnalysisSchema.nullable(),
    last_attempt: z
      .object({
        analysis_id: z.uuid(),
        status: savedAnalysisSchema.shape.status,
      })
      .strict()
      .nullable(),
  })
  .strict();
export const evaluationTakeawaySchema = z
  .object({
    text: z.string(),
    outcome: z.enum(['passed', 'failed', 'incomplete']),
    trial_ids: z.array(id),
  })
  .strict();
export type AnalysisFact = z.infer<typeof analysisFactSchema>;
export type AnalysisEvidence = z.infer<typeof analysisEvidenceSchema>;
export type AnalystOutput = z.infer<typeof analystOutputSchema>;
export type SavedAnalysis = z.infer<typeof savedAnalysisSchema>;
export type EvaluationAnalysis = z.infer<typeof evaluationAnalysisSchema>;
export type EvaluationTakeaway = z.infer<typeof evaluationTakeawaySchema>;
