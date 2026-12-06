import { z } from 'zod';
import { sha256Schema } from '../inputs.schema.ts';
import { controllerScopeSchema } from './ownership.schema.ts';

/** FOUND-64 pins one Linear fixture, one document and one read-only destination. */
export const MTEST_LINEAR_ENDPOINT = 'https://api.linear.app/graphql';
export const MTEST_LINEAR_HOST = 'api.linear.app';
export const MTEST_LINEAR_QUERY_VERSION = 'found62_mtest_snapshot_v1';
export const MTEST_LINEAR_DOCUMENT_SHA256 =
  '81bcad570808683178c43955a7c19425cf49cb0899ece2a77d125b74e5640705';
export const MTEST_TEAM = { id: '8066a00e-557a-4129-a436-f8ad34403d71', key: 'MTEST' } as const;
export const MTEST_PROJECT = {
  id: '41a87a92-1d03-4d04-ba96-1972e9a877e7',
  name: '[TEST ONLY] Malm Evaluation Sandbox',
} as const;

export const linearObservationErrorCodeSchema = z.enum([
  'LINEAR_OBSERVATION_PROFILE',
  'LINEAR_OBSERVATION_INVOCATION',
  'LINEAR_OBSERVATION_DESTINATION',
  'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE',
  'LINEAR_OBSERVATION_AUTH',
  'LINEAR_OBSERVATION_HTTP',
  'LINEAR_OBSERVATION_GRAPHQL',
  'LINEAR_OBSERVATION_LIMIT',
  'LINEAR_OBSERVATION_TRANSPORT',
  'LINEAR_OBSERVATION_CONFLICT',
  'LINEAR_OBSERVATION_UNRESOLVED',
]);
export type LinearObservationErrorCode = z.infer<typeof linearObservationErrorCodeSchema>;

/** A trial is read once before launch and once after the whole-pod stop. */
export const linearObservationPhaseSchema = z.enum(['before', 'after']);
export type LinearObservationPhase = z.infer<typeof linearObservationPhaseSchema>;
/** One automatic retry after a crash between request and receipt; never more. */
export const linearObservationGenerationSchema = z.union([z.literal(1), z.literal(2)]);
export type LinearObservationGeneration = z.infer<typeof linearObservationGenerationSchema>;

const boundedText = (max: number) => z.string().min(1).max(max);
const observedLabelSchema = z
  .object({
    id: z.uuid(),
    name: boundedText(200),
  })
  .strict();

/** The exact fields an observation records; nothing the caller supplies can widen them. */
export const mtestObservedIssueSchema = z
  .object({
    id: z.uuid(),
    identifier: boundedText(100),
    title: boundedText(2000),
    description: z.string().max(100_000).nullable(),
    priority: z.number().int().min(0).max(4),
    archivedAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    state: z
      .object({
        id: z.uuid(),
        name: boundedText(200),
        type: boundedText(100),
      })
      .strict()
      .nullable(),
    assignee: z.object({ id: z.uuid() }).strict().nullable(),
    team: z.object({ id: z.uuid(), key: boundedText(50) }).strict(),
    project: z
      .object({ id: z.uuid(), name: boundedText(500) })
      .strict()
      .nullable(),
    labels: z.array(observedLabelSchema).max(100),
  })
  .strict()
  .superRefine((issue, context) => {
    let previous: string | undefined;
    for (const label of issue.labels) {
      if (previous !== undefined && previous >= label.id) {
        context.addIssue({
          code: 'custom',
          path: ['labels'],
          message: 'Observed labels must be unique and sorted by id.',
        });
        return;
      }
      previous = label.id;
    }
  });
export type MtestObservedIssue = z.infer<typeof mtestObservedIssueSchema>;

/** Controller to child: one exact issue, the pinned fixture and the resolved address. */
export const linearObservationInvocationSchema = z
  .object({
    protocol: z.literal('linear_mtest_inspection_v1'),
    issue_id: z.uuid(),
    expected_team: z
      .object({ id: z.literal(MTEST_TEAM.id), key: z.literal(MTEST_TEAM.key) })
      .strict(),
    expected_project: z
      .object({ id: z.literal(MTEST_PROJECT.id), name: z.literal(MTEST_PROJECT.name) })
      .strict(),
    query_version: z.literal(MTEST_LINEAR_QUERY_VERSION),
    address: z.ipv4(),
    read_token: z.string().min(1).max(4096).regex(/^\S+$/u),
  })
  .strict();
export type LinearObservationInvocation = z.infer<typeof linearObservationInvocationSchema>;

/** Child to controller: one bounded snapshot; the token and destination are absent. */
export const linearObservationReplySchema = z
  .object({
    protocol: z.literal('linear_mtest_snapshot_v1'),
    query_version: z.literal(MTEST_LINEAR_QUERY_VERSION),
    document_sha256: sha256Schema,
    observed_at: z.iso.datetime(),
    issue: mtestObservedIssueSchema,
  })
  .strict();
export type LinearObservationReply = z.infer<typeof linearObservationReplySchema>;

/** Persisted request record: provenance without the credential. */
const observationProvenanceShape = {
  protocol: z.literal('linear_mtest_inspection_request_v2'),
  phase: linearObservationPhaseSchema,
  generation: linearObservationGenerationSchema,
  scope: controllerScopeSchema,
  identity: z.uuid(),
  issue_id: z.uuid(),
  source_sha256: sha256Schema,
  config_sha256: sha256Schema,
  artifact_sha256: sha256Schema,
  query_version: z.literal(MTEST_LINEAR_QUERY_VERSION),
  document_sha256: z.literal(MTEST_LINEAR_DOCUMENT_SHA256),
};
export const linearObservationRequestSchema = z.object(observationProvenanceShape).strict();
export type LinearObservationRequest = z.infer<typeof linearObservationRequestSchema>;

const observationReceiptShape = {
  scope: controllerScopeSchema,
  identity: z.uuid(),
  query_version: z.literal(MTEST_LINEAR_QUERY_VERSION),
  document_sha256: z.literal(MTEST_LINEAR_DOCUMENT_SHA256),
  source_sha256: sha256Schema,
  config_sha256: sha256Schema,
  artifact_sha256: sha256Schema,
  destination: z.literal(MTEST_LINEAR_ENDPOINT),
  observed_at: z.iso.datetime(),
  committed_at: z.iso.datetime(),
  issue: mtestObservedIssueSchema,
};
/** The before read binds only frozen work; the after read also binds the stop and release. */
export const linearObservationBeforeReceiptSchema = z
  .object({
    protocol: z.literal('linear_mtest_observation_v2'),
    phase: z.literal('before'),
    generation: linearObservationGenerationSchema,
    issue_id: z.uuid(),
    ...observationReceiptShape,
  })
  .strict();
export const linearObservationAfterReceiptSchema = z
  .object({
    protocol: z.literal('linear_mtest_observation_v2'),
    phase: z.literal('after'),
    generation: linearObservationGenerationSchema,
    issue_id: z.uuid(),
    ...observationReceiptShape,
    capture_sha256: sha256Schema,
    stop_proof_sha256: sha256Schema,
    pod_identity_sha256: sha256Schema,
    release_acknowledgement_sha256: sha256Schema,
    stopped_at: z.iso.datetime(),
    released_at: z.iso.datetime(),
  })
  .strict();
/** Immutable controller receipt; a credential-shaped extra field is refused. */
export const linearObservationReceiptSchema = z
  .discriminatedUnion('phase', [
    linearObservationBeforeReceiptSchema,
    linearObservationAfterReceiptSchema,
  ])
  .superRefine((receipt, context) => {
    if (
      receipt.phase === 'after' &&
      Date.parse(receipt.observed_at) < Date.parse(receipt.stopped_at)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['observed_at'],
        message: 'The final observation must follow the committed stop.',
      });
    }
  });
export type LinearObservationReceipt = z.infer<typeof linearObservationReceiptSchema>;

/** Terminal, non-secret marker: the phase cannot be sealed without operator action. */
export const linearObservationUnresolvedSchema = z
  .object({
    protocol: z.literal('linear_mtest_observation_unresolved_v1'),
    phase: linearObservationPhaseSchema,
    scope: controllerScopeSchema,
    reason: z.enum(['RECEIPT_CONFLICT', 'READ_EXHAUSTED', 'RELEASE_MISMATCH']),
    observed_at: z.iso.datetime(),
  })
  .strict();
export type LinearObservationUnresolved = z.infer<typeof linearObservationUnresolvedSchema>;
