import { createHash } from 'node:crypto';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_PROJECT,
  MTEST_TEAM,
  mtestObservedIssueSchema,
  type LinearObservationErrorCode,
  type MtestObservedIssue,
} from '@malm/eval-contracts';
import { mtestSnapshotEnvelopeSchema } from './snapshot.schema.ts';

/**
 * FOUND-64 pinned query. This text is runtime code, not caller input; its SHA-256
 * must stay equal to MTEST_LINEAR_DOCUMENT_SHA256.
 */
export const MTEST_SNAPSHOT_DOCUMENT = `query MtestProtectedSnapshot($id: String!) {
  issue(id: $id) {
    id
    identifier
    title
    description
    priority
    archivedAt
    createdAt
    updatedAt
    state { id name type }
    assignee { id }
    team { id key }
    project { id name }
    labels { nodes { id name } }
  }
}`;

export const mtestSnapshotDocumentSha256 = () =>
  createHash('sha256').update(MTEST_SNAPSHOT_DOCUMENT).digest('hex');

export class LinearObservationError extends Error {
  readonly code: LinearObservationErrorCode;

  constructor(code: LinearObservationErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/**
 * Map one GraphQL response to the exact observed fields. Team, project and issue
 * identity are checked against the pins, not against caller-suggested values.
 */
export const mapMtestSnapshot = (payload: unknown, issueId: string): MtestObservedIssue => {
  const envelope = mtestSnapshotEnvelopeSchema.safeParse(payload);
  if (!envelope.success) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_GRAPHQL',
      'Linear returned an unexpected response.',
    );
  }
  if (envelope.data.errors && envelope.data.errors.length > 0) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_GRAPHQL',
      'Linear returned GraphQL errors.',
    );
  }
  const issue = envelope.data.data?.issue;
  if (!issue) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_GRAPHQL',
      'Linear returned no issue for the exact UUID.',
    );
  }
  if (issue.id !== issueId) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_GRAPHQL',
      'Linear returned a different issue UUID.',
    );
  }
  if (issue.team.id !== MTEST_TEAM.id || issue.team.key !== MTEST_TEAM.key) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_GRAPHQL',
      'The observed issue is not in the pinned MTEST team.',
    );
  }
  if (
    !issue.project ||
    issue.project.id !== MTEST_PROJECT.id ||
    issue.project.name !== MTEST_PROJECT.name
  ) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_GRAPHQL',
      'The observed issue is not in the pinned sandbox project.',
    );
  }
  const labels = [...issue.labels.nodes].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
  if (new Set(labels.map((label) => label.id)).size !== labels.length) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_GRAPHQL',
      'Linear returned duplicate label ids.',
    );
  }
  const observed = mtestObservedIssueSchema.safeParse({ ...issue, labels });
  if (!observed.success) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_GRAPHQL',
      'Linear returned an invalid observation.',
    );
  }
  return observed.data;
};

/** Reproduce the pin from the actual document; a mismatch stops the observation. */
export const assertPinnedDocument = () => {
  if (mtestSnapshotDocumentSha256() !== MTEST_LINEAR_DOCUMENT_SHA256) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_INVOCATION',
      'The pinned Linear document changed.',
    );
  }
};
