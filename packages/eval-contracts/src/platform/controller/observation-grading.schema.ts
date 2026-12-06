import { z } from 'zod';
import { sha256Schema } from '../inputs.schema.ts';
import { MTEST_LINEAR_DOCUMENT_SHA256, MTEST_LINEAR_QUERY_VERSION } from './observation.schema.ts';

/**
 * Every observed issue field that must survive the task; only the title and update time may
 * move. `project` and `team` are also pinned to the MTEST fixture before this list is compared.
 */
export const MTEST_PROTECTED_FIELDS = [
  'archivedAt',
  'assignee',
  'createdAt',
  'description',
  'id',
  'identifier',
  'labels',
  'priority',
  'project',
  'state',
  'team',
] as const;
export const MTEST_OBSERVATION_ALLOWED_FIELDS = ['title', 'updatedAt'] as const;
export const mtestProtectedFieldSchema = z.enum(MTEST_PROTECTED_FIELDS);

/** Bounded reasons a present, parseable pair still cannot support a verdict. */
export const mtestObservationReasonSchema = z.enum([
  'SCOPE_MISMATCH',
  'BINDING_MISMATCH',
  'ISSUE_MISMATCH',
  'FIXTURE_MISMATCH',
  'IDENTITY_REUSED',
]);
export type MtestObservationReason = z.infer<typeof mtestObservationReasonSchema>;

/**
 * The stable scope identity. A controller failover may change `request_id`,
 * `controller_id` and `controller_epoch` between the two reads, so only these
 * fields are compared. `org_id` is added by callers that hold an independent
 * source of it (the cloud verifier); it is always compared between the receipts.
 */
export const mtestObservationScopeSchema = z
  .object({
    org_id: z.string().min(1).optional(),
    execution_id: z.string().min(1),
    trial_id: z.string().min(1),
    attempt: z.number().int().positive(),
  })
  .strict();
export type MtestObservationScope = z.infer<typeof mtestObservationScopeSchema>;

const mtestObservationSnapshotSchema = z
  .object({
    identity: z.uuid(),
    observed_at: z.iso.datetime(),
    description_sha256: sha256Schema.nullable(),
  })
  .strict();

/** Bounded facts only; the exact values stay in the cited receipts. */
export const mtestObservationFactsSchema = z
  .object({
    issue_id: z.uuid(),
    query_version: z.literal(MTEST_LINEAR_QUERY_VERSION),
    document_sha256: z.literal(MTEST_LINEAR_DOCUMENT_SHA256),
    before: mtestObservationSnapshotSchema,
    after: mtestObservationSnapshotSchema,
    labels: z.object({ before: z.array(z.uuid()), after: z.array(z.uuid()) }).strict(),
    project_id: z.uuid().nullable(),
    team_id: z.uuid(),
    state_id: z.uuid().nullable(),
    changed: z.array(mtestProtectedFieldSchema),
  })
  .strict();
export type MtestObservationFacts = z.infer<typeof mtestObservationFactsSchema>;

export const mtestObservationUngradableSchema = z
  .object({ reason: mtestObservationReasonSchema })
  .strict();
