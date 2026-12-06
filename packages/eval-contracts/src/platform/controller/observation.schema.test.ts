import { expect, test } from 'vitest';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_QUERY_VERSION,
  MTEST_PROJECT,
  MTEST_TEAM,
  linearObservationBeforeReceiptSchema,
  linearObservationReceiptSchema,
  linearObservationRequestSchema,
  linearObservationUnresolvedSchema,
} from './observation.schema.ts';

const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
};
const issueId = '08b9022e-c2a9-4777-9673-02fd3179ca57';
const sha = 'a'.repeat(64);
const request = {
  protocol: 'linear_mtest_inspection_request_v2' as const,
  phase: 'before' as const,
  generation: 1 as const,
  scope,
  identity: '50000000-0000-4000-8000-000000000001',
  issue_id: issueId,
  source_sha256: sha,
  config_sha256: 'b'.repeat(64),
  artifact_sha256: 'c'.repeat(64),
  query_version: MTEST_LINEAR_QUERY_VERSION,
  document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
};
const issue = {
  id: issueId,
  identifier: 'MTEST-1',
  title: 'Synthetic MTEST-1',
  description: null,
  priority: 2,
  archivedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  state: null,
  assignee: null,
  team: { id: MTEST_TEAM.id, key: MTEST_TEAM.key },
  project: { id: MTEST_PROJECT.id, name: MTEST_PROJECT.name },
  labels: [],
};
const receipt = {
  protocol: 'linear_mtest_observation_v2' as const,
  phase: 'before' as const,
  generation: 1 as const,
  scope,
  identity: request.identity,
  issue_id: issueId,
  query_version: MTEST_LINEAR_QUERY_VERSION,
  document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
  source_sha256: sha,
  config_sha256: request.config_sha256,
  artifact_sha256: request.artifact_sha256,
  destination: 'https://api.linear.app/graphql' as const,
  observed_at: '2026-11-02T00:00:00.000Z',
  committed_at: '2026-11-02T00:00:01.000Z',
  issue,
};
const after = {
  ...receipt,
  phase: 'after' as const,
  capture_sha256: 'd'.repeat(64),
  stop_proof_sha256: 'e'.repeat(64),
  pod_identity_sha256: 'f'.repeat(64),
  release_acknowledgement_sha256: 'd'.repeat(64),
  stopped_at: '2026-11-01T23:59:59.000Z',
  released_at: '2026-11-02T00:00:00.500Z',
};

test('a phase request is strict and carries only frozen provenance', () => {
  expect(linearObservationRequestSchema.parse(request)).toStrictEqual(request);

  for (const extra of [
    { read_token: 'secret' },
    { credential: 'secret' },
    { destination: 'https://api.linear.app/graphql' },
    { phase: 'during' },
    { generation: 3 },
  ]) {
    expect(linearObservationRequestSchema.safeParse({ ...request, ...extra }).success).toBe(false);
  }
  expect(linearObservationRequestSchema.safeParse({ ...request, scope: {} }).success).toBe(false);
});

test('the before receipt is phase-discriminated and refuses credential-shaped fields', () => {
  expect(linearObservationReceiptSchema.parse(receipt)).toStrictEqual(receipt);
  expect(linearObservationBeforeReceiptSchema.parse(receipt)).toStrictEqual(receipt);
  expect(
    linearObservationReceiptSchema.safeParse({ ...receipt, read_token: 'secret' }).success,
  ).toBe(false);
  expect(
    linearObservationReceiptSchema.safeParse({ ...after, stopped_at: undefined }).success,
  ).toBe(false);
});

test('the final receipt requires every stop and release reference', () => {
  expect(linearObservationReceiptSchema.parse(after)).toStrictEqual(after);

  for (const field of [
    'capture_sha256',
    'stop_proof_sha256',
    'pod_identity_sha256',
    'release_acknowledgement_sha256',
    'stopped_at',
    'released_at',
  ] as const) {
    const missing: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(after)) {
      if (key !== field) {
        missing[key] = value;
      }
    }
    expect(linearObservationReceiptSchema.safeParse(missing).success).toBe(false);
  }
});

test('a before receipt cannot carry final stop evidence and vice versa', () => {
  expect(
    linearObservationReceiptSchema.safeParse({
      ...receipt,
      capture_sha256: after.capture_sha256,
    }).success,
  ).toBe(false);
  expect(
    linearObservationReceiptSchema.safeParse({ ...after, capture_sha256: undefined }).success,
  ).toBe(false);
});

test('the final observation must not predate its committed stop', () => {
  expect(
    linearObservationReceiptSchema.safeParse({
      ...after,
      observed_at: '2026-11-01T23:00:00.000Z',
    }).success,
  ).toBe(false);
});

test('the unresolved marker is phase-scoped and carries no issue evidence', () => {
  const marker = {
    protocol: 'linear_mtest_observation_unresolved_v1' as const,
    phase: 'after' as const,
    scope,
    reason: 'READ_EXHAUSTED' as const,
    observed_at: '2026-11-02T00:00:00.000Z',
  };
  expect(linearObservationUnresolvedSchema.parse(marker)).toStrictEqual(marker);
  expect(linearObservationUnresolvedSchema.safeParse({ ...marker, issue }).success).toBe(false);
  expect(
    linearObservationUnresolvedSchema.safeParse({ ...marker, reason: 'UNKNOWN' }).success,
  ).toBe(false);
});
