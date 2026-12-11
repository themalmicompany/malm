import { z } from 'zod';
import { sha256Schema } from '../platform/inputs.schema.ts';
import { evalAuthMethodSchema } from '../config/eval-agent.schema.ts';
import { evaluationCompanySchema } from '../config/eval-config.schema.ts';
import { pluginFormatSchema } from '../config/eval-requirements.schema.ts';
import { evalSourceSchema } from '../config/eval-source.schema.ts';
import { pluginInspectionSchema } from '../preparation/prepared-eval-candidate.schema.ts';
import { independentJudgingSummarySchema } from './automatic-judgment.schema.ts';
import { gradingPolicySchema } from './grading-policy.schema.ts';
import {
  evaluationAnalysisSchema,
  evaluationTakeawaySchema,
} from './evaluation-analysis.schema.ts';

export const evaluationArtifactSchemaVersion = '0.2.0' as const;
export const evaluationResultsArtifactSchemaVersion = '0.4.0' as const;
const text = z.string().min(1);
const dateTime = z.iso.datetime();

export const evaluationSummarySchema = z
  .object({
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    ungradable: z.number().int().nonnegative(),
    errors: z.number().int().nonnegative(),
    not_graded: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    graded: z.number().int().nonnegative(),
    pass_rate: z.number().min(0).max(100).nullable(),
    coverage: z.number().min(0).max(100).nullable(),
  })
  .strict();

const publicRunErrorSchema = z
  .object({
    code: text,
    stage: z.enum(['readiness', 'initialization', 'task-preparation', 'execution', 'finalization']),
    message: text,
    hint: text,
  })
  .strict();

const candidateSchema = z
  .object({
    kind: z.enum(['cli', 'mcp-stdio', 'mcp-http', 'plugin']),
    format: pluginFormatSchema.optional(),
    components: pluginInspectionSchema.optional(),
    /** Where a plugin was loaded from; `sha256` is the digest of what was loaded. */
    source: evalSourceSchema.optional(),
    name: text,
    version: text.optional(),
    sha256: sha256Schema.optional(),
    commit: text.optional(),
  })
  .strict();

const scenarioSchema = z.object({ id: text, task: text }).strict();

const findingSchema = z
  .object({
    requirement_id: text,
    verdict: z.enum(['pass', 'fail', 'ungradable', 'error']),
    explanation: text,
  })
  .strict();

const reviewSchema = z
  .object({
    expectation_id: text,
    grade: z.enum(['passed', 'failed', 'ungradable', 'pending', 'error']),
    explanation: text,
    supporting_interaction: text.nullable(),
    attribution: z.literal('independent_judge'),
    judgment: z
      .object({
        judgment_id: z.uuid(),
        attempt_id: z.uuid(),
        sha256: sha256Schema,
      })
      .strict()
      .nullable(),
  })
  .strict();

const feedbackSchema = z
  .object({
    attribution: z.literal('agent_reported'),
    interface_usage: z.object({ used: z.boolean(), explanation: text }).strict(),
    friction: z.array(
      z
        .object({
          interaction: text,
          observation: text,
          impact: text,
          suggested_improvement: text.nullable(),
        })
        .strict(),
    ),
    helpful: z.array(z.object({ interaction: text, observation: text, benefit: text }).strict()),
  })
  .strict();

const availableTraceArtifactReferenceSchema = z
  .object({
    status: z.literal('available'),
    path: z.string().regex(/^traces\/[a-zA-Z0-9-]+\.json$/u),
  })
  .strict();
const unavailableTraceArtifactReferenceSchema = z
  .object({ status: z.literal('unavailable') })
  .strict();
export const traceArtifactReferenceSchema = z.discriminatedUnion('status', [
  availableTraceArtifactReferenceSchema,
  unavailableTraceArtifactReferenceSchema,
]);

const trialSchema = z
  .object({
    trial_id: text,
    attempt: z.number().int().positive(),
    scenario_id: text,
    repetition: z.number().int().positive(),
    execution_status: z.enum([
      'queued',
      'running',
      'completed',
      'failed',
      'cancelled',
      'not_started',
    ]),
    started_at: dateTime.optional(),
    finished_at: dateTime.optional(),
    coding_agent: z.enum(['codex', 'claude', 'opencode']),
    model: text,
    auth_method: evalAuthMethodSchema,
    coding_agent_version: text.optional(),
    result: z.enum(['passed', 'failed', 'ungradable', 'error', 'not_graded']),
    grade_status: z.enum(['available', 'pending', 'unavailable']),
    interruption: publicRunErrorSchema
      .optional()
      .describe(
        'A plan usage limit, revoked plan session or unavailable plan model that stopped the agent from producing target evidence. Execution errors stay separate from target failures.',
      ),
    judging: independentJudgingSummarySchema.optional(),
    grading: z
      .object({
        policy: gradingPolicySchema,
        task_execution_id: z.uuid().nullable(),
        task_outcome: z.enum(['completed', 'failed', 'cancelled']).nullable(),
        evidence_sha256: sha256Schema.nullable(),
        checks_sha256: sha256Schema.nullable(),
      })
      .strict()
      .optional(),
    trace: traceArtifactReferenceSchema,
    findings: z.array(findingSchema),
    reviews: z.array(reviewSchema),
    limitations: z.array(text),
    feedback: feedbackSchema.nullable(),
  })
  .strict();

export const evaluationResultsArtifactSchema = z
  .object({
    schema_version: z.literal(evaluationResultsArtifactSchemaVersion),
    generated_at: dateTime,
    evaluation_id: text,
    execution: z
      .object({
        execution_id: text,
        company: evaluationCompanySchema,
        status: z.enum(['running', 'completed', 'failed', 'cancelled']),
        created_at: dateTime,
        finished_at: dateTime.nullable(),
        failure: publicRunErrorSchema.nullable(),
        finalization_errors: z.array(publicRunErrorSchema),
        grading_errors: z.array(text),
        interface: z.enum(['cli', 'mcp', 'plugin']),
        candidate: candidateSchema,
        summary: evaluationSummarySchema,
        takeaway: evaluationTakeawaySchema.optional(),
        analysis: evaluationAnalysisSchema.optional(),
        coding_agents: z.array(
          z
            .object({
              coding_agent: z.enum(['codex', 'claude', 'opencode']),
              model: text,
              auth_method: evalAuthMethodSchema,
              summary: evaluationSummarySchema,
            })
            .strict(),
        ),
        scenarios: z.array(scenarioSchema),
        trials: z.array(trialSchema),
      })
      .strict(),
    report: z.literal('report.html'),
  })
  .strict()
  .describe(
    'Evaluation result artifact for agents, websites and reviewed publication. Raw evidence, credentials and machine-local paths are excluded.',
  );

export type EvaluationResultsArtifact = z.infer<typeof evaluationResultsArtifactSchema>;
