import { z } from 'zod';
import { sha256Schema } from '../platform/inputs.schema.ts';
import { evalAgentSchema } from '../config/eval-agent.schema.ts';
import { checkEvidenceReferenceSchema } from './grade.schema.ts';

const text = z.string().min(1);
const hash = sha256Schema;

const sourceFields = {
  source_id: text,
  original: checkEvidenceReferenceSchema,
  role: z.enum([
    'task',
    'trajectory',
    'native',
    'artifact',
    'collection',
    'preparation',
    'recorder',
  ]),
};

const availableJudgeSourceSchema = z
  .object({
    ...sourceFields,
    status: z.literal('available'),
    path: text,
    format: z.enum(['json', 'jsonl', 'text', 'binary']),
    bytes: z.number().int().nonnegative(),
    sha256: hash,
    original_sha256: hash,
    redacted: z.boolean(),
  })
  .strict();
const unavailableJudgeSourceSchema = z
  .object({ ...sourceFields, status: z.literal('unavailable'), reason: text })
  .strict();
export const judgeEvidenceSourceSchema = z.discriminatedUnion('status', [
  availableJudgeSourceSchema,
  unavailableJudgeSourceSchema,
]);

export const judgeEvidenceManifestSchema = z
  .object({
    version: z.literal(2),
    execution_id: text,
    trial_id: text,
    limitations: z.array(text),
    sources: z.array(judgeEvidenceSourceSchema).min(1),
  })
  .strict()
  .superRefine((value, context) => {
    const ids = value.sources.map((source) => source.source_id);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({
        code: 'custom',
        path: ['sources'],
        message: 'Evidence source IDs must be unique.',
      });
    }
  });

const citationSourceId = text.describe(
  'Exact source_id from manifest.json, such as source-1.json. Copy it exactly, including any extension.',
);
const jsonJudgeCitationSchema = z
  .object({
    source_id: citationSourceId,
    pointer: z
      .string()
      .describe(
        'RFC 6901 pointer for format=json only. Use zero-based array positions: the first step is /steps/0 regardless of its step_id. Resolve the pointer against the source before submitting. Prefer a verified physical line when unsure.',
      ),
    line: z.null(),
  })
  .strict();
const lineJudgeCitationSchema = z
  .object({
    source_id: citationSourceId,
    pointer: z.null(),
    line: z
      .number()
      .int()
      .positive()
      .describe(
        'One-based physical file line for manifest format=json, jsonl or text. A JSONL file is not a JSON array; cite its line, not a JSON pointer.',
      ),
  })
  .strict();
export const judgeCitationSchema = z.union([jsonJudgeCitationSchema, lineJudgeCitationSchema]);

const judgmentFields = {
  expectation_id: text,
  grade: z.enum(['passed', 'failed', 'ungradable']),
  explanation: text,
  evidence: z.array(judgeCitationSchema).max(100),
  limitations: z.array(text),
};

export const independentJudgmentSchema = z
  .object(judgmentFields)
  .strict()
  .superRefine((value, context) => {
    if (value.grade === 'ungradable' && value.limitations.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['limitations'],
        message: 'An ungradable judgment must identify its limitation.',
      });
    }
  });

/** New submissions cite file lines. Retained judgments can still use JSON pointers. */
export const independentJudgmentSubmissionSchema = independentJudgmentSchema.safeExtend({
  evidence: z.array(lineJudgeCitationSchema).min(1).max(100),
});

const attemptFields = {
  version: z.literal(5),
  task_execution_id: text.nullable(),
  policy_version: z.literal('independent-v1'),
  judgment_id: z.uuid(),
  attempt_id: z.uuid(),
  execution_id: text,
  trial_id: text,
  expectation_id: text,
  expectation: text,
  expectation_sha256: hash,
  evidence_sha256: hash,
  prompt_sha256: hash,
  schema_sha256: hash,
  reviewer: evalAgentSchema,
  runtime: z
    .object({ image_id: text, client_version: text, rewardkit_version: text })
    .strict()
    .nullable(),
  selection: z
    .object({
      source: z.enum(['default', 'explicit', 'task-model']),
      position: z.number().int().nonnegative().max(3),
      previous_attempt_id: z.uuid().nullable(),
      fallback_reason: text.nullable(),
      retry: z.literal('validation').optional(),
      reasoning_effort: z.literal('high').nullable(),
    })
    .strict(),
  concurrency: z
    .object({ configured: z.number().int().positive(), effective: z.number().int().positive() })
    .strict(),
  timeout_seconds: z.number().int().nonnegative(),
  created_at: z.iso.datetime(),
  started_at: z.iso.datetime().nullable(),
  finished_at: z.iso.datetime().nullable(),
  usage: z.record(z.string(), z.json()),
  raw_output: text,
  logs: text,
};

const active = z
  .object(attemptFields)
  .extend({ status: z.enum(['queued', 'running']) })
  .strict();
const completed = z
  .object(attemptFields)
  .extend({
    status: z.literal('completed'),
    runtime: z.object({ image_id: text, client_version: text, rewardkit_version: text }).strict(),
    judgment: independentJudgmentSchema,
  })
  .strict();
const failed = z
  .object(attemptFields)
  .extend({
    status: z.enum(['error', 'timed_out', 'cancelled']),
    error: z.object({ code: text, message: text }).strict(),
  })
  .strict();
export const reviewAttemptSchema = z.discriminatedUnion('status', [active, completed, failed]);

export type JudgeEvidenceSource = z.infer<typeof judgeEvidenceSourceSchema>;
export type JudgeEvidenceManifest = z.infer<typeof judgeEvidenceManifestSchema>;
export type ReviewAttempt = z.infer<typeof reviewAttemptSchema>;
