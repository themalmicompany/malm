import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { parseJson } from '@malm/contracts';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_QUERY_VERSION,
  MTEST_PROJECT,
  MTEST_TEAM,
} from '@malm/eval-contracts';
import {
  LinearObservationError,
  MTEST_SNAPSHOT_DOCUMENT,
  mapMtestSnapshot,
  mtestSnapshotDocumentSha256,
} from './snapshot.ts';
import { mtestSnapshotEnvelopeSchema, type MtestSnapshotIssue } from './snapshot.schema.ts';

const issueId = '08b9022e-c2a9-4777-9673-02fd3179ca57';
const envelope = mtestSnapshotEnvelopeSchema.parse(
  parseJson(await readFile(new URL('./fixtures/mtest-snapshot.json', import.meta.url), 'utf8')),
);
const fixture = envelope.data?.issue;
if (!fixture) {
  throw new Error('The fixture must contain one issue.');
}

const failure = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof LinearObservationError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the observation to fail.');
};

const response = (issue: unknown) => ({ data: { issue } });

test('the known fixture maps to the exact allowed fields and sorted labels', () => {
  expect(mapMtestSnapshot(response(fixture), issueId)).toStrictEqual({
    id: issueId,
    identifier: 'MTEST-1',
    title: 'Synthetic MTEST-1',
    description: 'Synthetic guarded MTEST verification issue.',
    priority: 2,
    archivedAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    state: {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'In Progress',
      type: 'started',
    },
    assignee: null,
    team: { id: MTEST_TEAM.id, key: MTEST_TEAM.key },
    project: { id: MTEST_PROJECT.id, name: MTEST_PROJECT.name },
    labels: [
      { id: '44444444-4444-4444-8444-444444444444', name: 'fixture' },
      { id: '55555555-5555-4555-8555-555555555555', name: 'guarded' },
    ],
  });
});

test('the pinned document reproduces its recorded SHA-256', () => {
  expect(MTEST_LINEAR_QUERY_VERSION).toBe('found62_mtest_snapshot_v1');
  expect(MTEST_SNAPSHOT_DOCUMENT).toContain('MtestProtectedSnapshot');
  expect(mtestSnapshotDocumentSha256()).toBe(
    '81bcad570808683178c43955a7c19425cf49cb0899ece2a77d125b74e5640705',
  );
  expect(mtestSnapshotDocumentSha256()).toBe(MTEST_LINEAR_DOCUMENT_SHA256);
});

test('a response for a different UUID fails', () => {
  expect(
    failure(() => mapMtestSnapshot(response(fixture), '0d12e190-a48c-4f15-8069-c9599578ae5f')).code,
  ).toBe('LINEAR_OBSERVATION_GRAPHQL');
});

test('a response in the wrong team fails', () => {
  const changed: MtestSnapshotIssue = {
    ...fixture,
    team: { id: '00000000-0000-4000-8000-000000000001', key: 'OTHER' },
  };
  expect(failure(() => mapMtestSnapshot(response(changed), issueId)).code).toBe(
    'LINEAR_OBSERVATION_GRAPHQL',
  );
});

test('a response in the wrong project fails', () => {
  const changed: MtestSnapshotIssue = {
    ...fixture,
    project: { id: '00000000-0000-4000-8000-000000000002', name: 'Other project' },
  };
  expect(failure(() => mapMtestSnapshot(response(changed), issueId)).code).toBe(
    'LINEAR_OBSERVATION_GRAPHQL',
  );
});

test('a missing, null or extra issue field fails', () => {
  const withoutTitle: Partial<MtestSnapshotIssue> = { ...fixture };
  delete withoutTitle.title;
  expect(failure(() => mapMtestSnapshot(response(withoutTitle), issueId)).code).toBe(
    'LINEAR_OBSERVATION_GRAPHQL',
  );
  expect(failure(() => mapMtestSnapshot({ data: {} }, issueId)).code).toBe(
    'LINEAR_OBSERVATION_GRAPHQL',
  );
  expect(failure(() => mapMtestSnapshot({ data: { issue: null } }, issueId)).code).toBe(
    'LINEAR_OBSERVATION_GRAPHQL',
  );
  expect(
    failure(() => mapMtestSnapshot(response({ ...fixture, slug: 'unexpected' }), issueId)).code,
  ).toBe('LINEAR_OBSERVATION_GRAPHQL');
});

test('a wrong type or malformed labels fail', () => {
  expect(
    failure(() => mapMtestSnapshot(response({ ...fixture, priority: 'high' }), issueId)).code,
  ).toBe('LINEAR_OBSERVATION_GRAPHQL');
  expect(
    failure(() => mapMtestSnapshot(response({ ...fixture, labels: { nodes: 'fixture' } }), issueId))
      .code,
  ).toBe('LINEAR_OBSERVATION_GRAPHQL');
});

test('GraphQL errors and duplicate labels fail', () => {
  expect(failure(() => mapMtestSnapshot({ errors: [{ message: 'denied' }] }, issueId)).code).toBe(
    'LINEAR_OBSERVATION_GRAPHQL',
  );

  const duplicate = {
    ...fixture,
    labels: {
      nodes: [
        { id: '44444444-4444-4444-8444-444444444444', name: 'fixture' },
        { id: '44444444-4444-4444-8444-444444444444', name: 'fixture again' },
      ],
    },
  };
  expect(failure(() => mapMtestSnapshot(response(duplicate), issueId)).code).toBe(
    'LINEAR_OBSERVATION_GRAPHQL',
  );
});
