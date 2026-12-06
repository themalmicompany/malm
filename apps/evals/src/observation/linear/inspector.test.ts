import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { RequestOptions } from 'node:https';
import { expect, test } from 'vitest';
import { parseJson } from '@malm/contracts';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_QUERY_VERSION,
  MTEST_PROJECT,
  MTEST_TEAM,
  type LinearObservationReply,
} from '@malm/eval-contracts';
import {
  inspectLinearIssue,
  postMtestSnapshot,
  runLinearInspector,
  type LinearSnapshotClient,
  type LinearSnapshotRequest,
  type LinearSnapshotResponse,
} from './inspector.ts';

const issueId = '08b9022e-c2a9-4777-9673-02fd3179ca57';
const token = 'fixture-linear-read-token-0123456789';
const address = '1.1.1.1';

const invocation = {
  protocol: 'linear_mtest_inspection_v1',
  issue_id: issueId,
  expected_team: { id: MTEST_TEAM.id, key: MTEST_TEAM.key },
  expected_project: { id: MTEST_PROJECT.id, name: MTEST_PROJECT.name },
  query_version: MTEST_LINEAR_QUERY_VERSION,
  address,
  read_token: token,
};

const observedIssue = {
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
  labels: [{ id: '44444444-4444-4444-8444-444444444444', name: 'fixture' }],
};

const reply = (overrides: { observed_at?: string } = {}): LinearObservationReply => ({
  protocol: 'linear_mtest_snapshot_v1',
  query_version: MTEST_LINEAR_QUERY_VERSION,
  document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
  observed_at: overrides.observed_at ?? new Date().toISOString(),
  issue: observedIssue,
});

const snapshotResponse = JSON.stringify({
  data: {
    issue: {
      ...observedIssue,
      labels: { nodes: observedIssue.labels },
    },
  },
});

class FakeResponse extends EventEmitter implements LinearSnapshotResponse {
  statusCode: number;
  private readonly payload: string;
  private closed = false;

  constructor(statusCode: number, payload: string) {
    super();
    this.statusCode = statusCode;
    this.payload = payload;
  }

  resume(): void {}

  destroy(): void {
    this.closed = true;
  }

  complete(): void {
    if (this.closed) {
      return;
    }
    this.emit('data', Buffer.from(this.payload));
    this.emit('end');
  }
}

class FakeRequest extends EventEmitter implements LinearSnapshotClient {
  run: (body: string) => void = () => {};

  end(body: string): void {
    this.run(body);
  }
}

const sender = (response: FakeResponse | Error) => {
  const calls: RequestOptions[] = [];
  const bodies: string[] = [];
  const send: LinearSnapshotRequest = (options, callback) => {
    calls.push(options);
    const request = new FakeRequest();
    request.run = (body) => {
      bodies.push(body);
      queueMicrotask(() => {
        if (response instanceof Error) {
          request.emit('error', response);
          return;
        }
        callback(response);
        response.complete();
      });
    };
    return request;
  };
  return { send, calls, bodies };
};

test('the transport posts once to the fixed host and path with the pinned address', async () => {
  const { send, calls, bodies } = sender(new FakeResponse(200, snapshotResponse));

  await expect(
    postMtestSnapshot({ address, token, issue_id: issueId }, send),
  ).resolves.toStrictEqual(parseJson(snapshotResponse));

  expect(calls).toHaveLength(1);
  const call = calls[0];
  if (!call) {
    throw new Error('The transport did not issue a request.');
  }
  expect(call).toMatchObject({
    protocol: 'https:',
    host: address,
    port: 443,
    path: '/graphql',
    method: 'POST',
    servername: 'api.linear.app',
    headers: {
      host: 'api.linear.app',
      authorization: token,
      'content-type': 'application/json',
    },
  });
  expect(typeof call.lookup).toBe('function');
  const lookup = call.lookup;
  if (!lookup) {
    throw new Error('The transport did not pin its address lookup.');
  }
  const resolved = await new Promise<{ address: string; family: number }>((resolve, reject) => {
    lookup('api.linear.app', {}, (error, address, family) => {
      if (error) {
        reject(error);
        return;
      }
      if (typeof address !== 'string' || typeof family !== 'number') {
        reject(new Error('The lookup did not return one pinned address.'));
        return;
      }
      resolve({ address, family });
    });
  });
  expect(resolved).toStrictEqual({ address, family: 4 });
  expect(bodies).toHaveLength(1);
  const body = bodies[0];
  if (!body) {
    throw new Error('The transport did not send a body.');
  }
  expect(body).toContain(issueId);
  expect(body).toContain('MtestProtectedSnapshot');
  expect(body).not.toContain('endpoint');
  const parsed = parseJson(body);
  const query =
    typeof parsed === 'object' && parsed !== null && 'query' in parsed
      ? parsed['query']
      : undefined;
  if (typeof query !== 'string') {
    throw new Error('The transport did not send the pinned query document.');
  }
  expect(createHash('sha256').update(query).digest('hex')).toBe(
    '81bcad570808683178c43955a7c19425cf49cb0899ece2a77d125b74e5640705',
  );
});

test('a wrong issue, destination or address is refused before any request', async () => {
  const { send, calls } = sender(new FakeResponse(200, snapshotResponse));

  await expect(
    inspectLinearIssue({ ...invocation, endpoint: 'https://example.com/graphql' }, send),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_INVOCATION' });
  await expect(
    inspectLinearIssue({ ...invocation, issue_id: 'not-a-uuid' }, send),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_INVOCATION' });
  await expect(
    inspectLinearIssue({ ...invocation, address: 'not-an-address' }, send),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_INVOCATION' });
  await expect(
    inspectLinearIssue({ ...invocation, expected_team: { id: MTEST_TEAM.id, key: 'OTHER' } }, send),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_INVOCATION' });
  expect(calls).toHaveLength(0);
});

test('a full response returns the pinned reply and never exposes the token', async () => {
  const { send } = sender(new FakeResponse(200, snapshotResponse));

  const result = await inspectLinearIssue(invocation, send);

  expect(result.issue).toStrictEqual(observedIssue);
  expect(result.document_sha256).toBe(MTEST_LINEAR_DOCUMENT_SHA256);
  expect(JSON.stringify(result)).not.toContain(token);
});

test('auth, HTTP, GraphQL and transport failures stay bounded', async () => {
  const cases = [
    [new FakeResponse(401, '{}'), 'LINEAR_OBSERVATION_AUTH'],
    [new FakeResponse(403, '{}'), 'LINEAR_OBSERVATION_AUTH'],
    [new FakeResponse(500, '{}'), 'LINEAR_OBSERVATION_HTTP'],
    [new Error('socket reset'), 'LINEAR_OBSERVATION_TRANSPORT'],
  ] as const;

  for (const [response, code] of cases) {
    const { send } = sender(response);
    const error = await inspectLinearIssue(invocation, send).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code });
    expect(String(error)).not.toContain(token);
  }

  const errors = sender(new FakeResponse(200, '{"errors":[{"message":"denied"}]}'));
  await expect(inspectLinearIssue(invocation, errors.send)).rejects.toMatchObject({
    code: 'LINEAR_OBSERVATION_GRAPHQL',
  });
});

test('an oversized response is refused', async () => {
  const { send } = sender(new FakeResponse(200, 'x'.repeat(256 * 1024 + 1)));

  await expect(inspectLinearIssue(invocation, send)).rejects.toMatchObject({
    code: 'LINEAR_OBSERVATION_LIMIT',
  });
});

test('the entry runner refuses an unsafe profile or oversized stdin', async () => {
  const stream = () => Readable.from([JSON.stringify(invocation)]);
  const inspect = () => Promise.resolve(reply());

  await expect(
    runLinearInspector({ uid: 1000, environment: ['PATH'], stream: stream(), inspect }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_PROFILE' });
  await expect(
    runLinearInspector({
      uid: 2000,
      environment: ['PATH', 'DATABASE_URL'],
      stream: stream(),
      inspect,
    }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_PROFILE' });
  await expect(
    runLinearInspector({
      uid: 2000,
      environment: ['PATH'],
      stream: Readable.from(['x'.repeat(64 * 1024 + 1)]),
      inspect,
    }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_LIMIT' });
});

test('the entry runner refuses an invalid invocation before inspecting', async () => {
  const inspect = () => Promise.resolve(reply());

  await expect(
    runLinearInspector({
      uid: 2000,
      environment: ['PATH'],
      stream: Readable.from(['not json']),
      inspect,
    }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_INVOCATION' });
  await expect(
    runLinearInspector({
      uid: 2000,
      environment: ['PATH'],
      stream: Readable.from([JSON.stringify({ ...invocation, read_token: 'two words' })]),
      inspect,
    }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_INVOCATION' });
});

test('the entry runner writes one reply line without the token', async () => {
  const expected = reply();
  const inspect = () => Promise.resolve(expected);

  const result = await runLinearInspector({
    uid: 2000,
    environment: ['PATH'],
    stream: Readable.from([JSON.stringify(invocation)]),
    inspect,
  });

  expect(parseJson(result.stdout)).toStrictEqual(expected);
  expect(result.stdout).not.toContain(token);
});
