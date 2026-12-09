import { Readable } from 'node:stream';
import { expect, afterEach, test, vi } from 'vitest';
import { canonicalJson, toJsonValue, sha256, ApiError } from '@malm/contracts';
import {
  runRecordSchema,
  workerCheckpointSchema,
  workerGradeCheckpointSchema,
  gradeWorkRequestSchema,
  rerunWorkRequestSchema,
  composeRerunCheckpoint,
  validateGradeBaseline,
} from '@malm/eval-contracts';
import { publicationSecretResolver } from '../../../apps/api/src/evals/publication/runtime/secrets.ts';
import { openDatabase } from '../../../apps/api/src/database/connection.ts';
import { createObjectStore } from '../../../packages/object-storage/src/objects.ts';
import { candidate, config } from '../../../apps/evals/src/execution/rerun.fixture.ts';

const id = '10000000-0000-4000-8000-000000000001';
const nonce = 'expired-forwarding-capability-fixture';
const durable = 'original-company-credential-fixture';
const hash = (value: string) => sha256(Buffer.from(value));
const databases: ReturnType<typeof openDatabase>[] = [];
const stores: ReturnType<typeof createObjectStore>[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.$client.end()));
  for (const store of stores.splice(0)) {
    store.close();
  }
});

const fixture = (fingerprints: string[], ephemeral?: string[], checked = true) => {
  const record = runRecordSchema.parse({
    execution_id: id,
    evaluation_id: id,
    status: 'completed',
    created_at: '2026-10-31T00:00:00.000Z',
    config: { ...config, evaluation_id: id },
    grading_policy: 'independent-v1',
    candidate,
    harbor_directory: '/retained/evidence',
    redaction_sha256: fingerprints,
  });
  const body = Buffer.from(canonicalJson(toJsonValue(record)).bytes);
  const manifest = workerCheckpointSchema.parse({
    schema_version: 1,
    org_id: id,
    evaluation_id: id,
    worker_id: id,
    execution_id: id,
    request_id: id,
    owner_epoch: 1,
    action_revision: 1,
    sequence: 1,
    status: 'completed',
    config_sha256: canonicalJson(toJsonValue(record.config)).hash,
    input_sha256: 'a'.repeat(64),
    preparation_sha256: 'b'.repeat(64),
    release_hash: 'c'.repeat(64),
    ...(checked ? { redaction_checked: true } : {}),
    ...(ephemeral === undefined ? {} : { ephemeral_redaction_sha256: ephemeral }),
    attempts: [
      {
        trial_id: 'scenario-0-coding-agent-0-repeat-1',
        attempt: 1,
        status: 'completed',
        record: 'trials/scenario-0-coding-agent-0-repeat-1/attempts/1/trial.json',
        grade: null,
      },
    ],
    files: [
      { path: 'execution.json', bytes: body.length, sha256: hash(body.toString()) },
      {
        path: 'trials/scenario-0-coding-agent-0-repeat-1/attempts/1/trial.json',
        bytes: 2,
        sha256: hash('{}'),
      },
    ],
  });
  const prefix = `orgs/${id}/evaluations/${id}/executions/${id}`;
  const serialized = Buffer.from(canonicalJson(toJsonValue(manifest)).bytes);
  const source = {
    key: `${prefix}/checkpoints/${hash(serialized.toString())}/manifest.json`,
    bytes: serialized.length,
    sha256: hash(serialized.toString()),
  };
  const objects = new Map([
    [source.key, serialized],
    [`${prefix}/objects/${hash(body.toString())}`, body],
  ]);
  const store = createObjectStore({
    endpoint: 'https://storage.invalid',
    region: 'fixture',
    accessKeyId: 'fixture',
    secretAccessKey: 'fixture',
  });
  stores.push(store);
  vi.spyOn(store, 'readVerified').mockImplementation((reference) => {
    const bytes = objects.get(reference.key);
    expect.assert(bytes);
    expect({ bytes: bytes.length, sha256: hash(bytes.toString()) }).toStrictEqual({
      bytes: reference.bytes,
      sha256: reference.sha256,
    });
    return Promise.resolve(Readable.from([bytes]));
  });
  return { store, source, manifest, record };
};

const database = () => {
  const database = openDatabase('postgresql://fixture.invalid/malm');
  databases.push(database);
  const result = { command: 'SELECT', rowCount: 0, oid: 0, fields: [] };
  const query = vi.fn<() => Promise<unknown>>().mockResolvedValue({ ...result, rows: [] });
  Object.defineProperty(database.$client, 'query', { value: query });
  return database;
};

test('publication accepts expired model capabilities only with checked, matching provenance', async () => {
  const retained = fixture([hash(nonce)], [hash(nonce)]);
  const resolve = publicationSecretResolver({
    tenant: database(),
    store: retained.store,
    bucket: 'evidence',
  });
  expect(
    await resolve({ orgId: id, evaluationId: id, executionId: id, source: retained.source }),
  ).toStrictEqual([]);
  for (const invalid of [
    fixture([hash(nonce)]),
    fixture([hash(nonce)], [hash('unrelated')]),
    fixture([hash(nonce)], undefined, false),
  ]) {
    await expect(
      publicationSecretResolver({ tenant: database(), store: invalid.store, bucket: 'evidence' })({
        orgId: id,
        evaluationId: id,
        executionId: id,
        source: invalid.source,
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ApiError && error.code === 'PUBLICATION_CONNECTIONS_UNAVAILABLE',
    );
  }
  expect(() => fixture([hash(nonce)], [hash(nonce)], false)).toThrow();
});

test('a durable redaction fingerprint without an approved connection is refused', async () => {
  const retained = fixture([hash(nonce), hash(durable)], [hash(nonce)]);
  await expect(
    publicationSecretResolver({ tenant: database(), store: retained.store, bucket: 'evidence' })({
      orgId: id,
      evaluationId: id,
      executionId: id,
      source: retained.source,
    }),
  ).rejects.toSatisfy(
    (error: unknown) =>
      error instanceof ApiError && error.code === 'PUBLICATION_CONNECTIONS_UNAVAILABLE',
  );
  const connections = { decrypt: vi.fn(), encrypt: vi.fn() };
  await expect(
    publicationSecretResolver({
      tenant: database(),
      store: retained.store,
      bucket: 'evidence',
      connections,
    })({ orgId: id, evaluationId: id, executionId: id, source: retained.source }),
  ).rejects.toSatisfy(
    (error: unknown) =>
      error instanceof ApiError && error.code === 'PUBLICATION_CONNECTIONS_UNAVAILABLE',
  );
});

test('the resolver returns nothing for a definition and refuses an execution without its own checkpoint', async () => {
  const retained = fixture([hash(nonce)], [hash(nonce)]);
  const resolve = publicationSecretResolver({
    tenant: database(),
    store: retained.store,
    bucket: 'evidence',
  });
  await expect(resolve({ orgId: id, evaluationId: id })).resolves.toStrictEqual([]);
  for (const call of [
    () => resolve({ orgId: id, evaluationId: id, executionId: id }),
    () => resolve({ orgId: id, evaluationId: id, executionId: id, source: null }),
    () =>
      resolve({
        orgId: '10000000-0000-4000-8000-000000000009',
        evaluationId: id,
        executionId: id,
        source: retained.source,
      }),
  ]) {
    await expect(call()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ApiError && error.code === 'PUBLICATION_CONNECTIONS_UNAVAILABLE',
    );
  }
});

test('saved grading cannot change capability provenance and reruns retain both source sets', () => {
  const retained = fixture([hash(nonce)], [hash(nonce)]);
  const baseline = retained.manifest;
  const next = '10000000-0000-4000-8000-000000000002';
  const request = {
    request_id: next,
    request_hash: 'd'.repeat(64),
    action_revision: 2,
    state: 'finished',
    requested_by: { kind: 'api-key', id: 'fixture' },
    requested_at: '2026-10-31T00:01:00.000Z',
    baseline: {
      manifest_sha256: canonicalJson(toJsonValue(baseline)).hash,
      checkpoint: retained.source,
    },
  };
  const work = gradeWorkRequestSchema.parse({
    ...request,
    action: 'grade',
    grading_revisions: [
      {
        trial_id: baseline.attempts[0]?.trial_id,
        attempt: 1,
        grade_id: next,
        created_at: '2026-10-31T00:01:00.000Z',
      },
    ],
  });
  const grade = workerGradeCheckpointSchema.parse({
    ...baseline,
    kind: 'grade',
    baseline: work.baseline,
    request_id: next,
    owner_epoch: 2,
    source_owner_epoch: 1,
    action_revision: 2,
    status: 'failed',
  });
  validateGradeBaseline(grade, baseline, work);
  expect(() => {
    validateGradeBaseline(
      { ...grade, ephemeral_redaction_sha256: [hash(durable)] },
      baseline,
      work,
    );
  }).toThrow();
  const rerun = rerunWorkRequestSchema.parse({
    ...request,
    action: 'rerun',
    rerun_trials: [
      {
        trial_id: baseline.attempts[0]?.trial_id,
        scenario_id: 'scenario-0',
        coding_agent_index: 0,
        repetition: 1,
        attempt: 2,
      },
    ],
  });
  const task = workerCheckpointSchema.parse({
    ...baseline,
    request_id: next,
    owner_epoch: 2,
    action_revision: 2,
    ephemeral_redaction_sha256: [hash('second-capability')],
    attempts: baseline.attempts.map((attempt) => ({
      ...attempt,
      attempt: 2,
      record: attempt.record.replace('/attempts/1/', '/attempts/2/'),
    })),
    files: baseline.files.map((file) => ({
      ...file,
      path: file.path.replace('/attempts/1/', '/attempts/2/'),
    })),
  });
  const execution = { path: 'execution.json', bytes: 2, sha256: hash('{}') };
  expect(
    composeRerunCheckpoint(baseline, task, rerun, execution).ephemeral_redaction_sha256,
  ).toStrictEqual([hash(nonce), hash('second-capability')].sort());
  const unchecked = { ...task };
  delete unchecked.redaction_checked;
  delete unchecked.ephemeral_redaction_sha256;
  const composed = composeRerunCheckpoint(
    baseline,
    workerCheckpointSchema.parse(unchecked),
    rerun,
    execution,
  );
  expect({
    checked: composed.redaction_checked,
    capabilities: composed.ephemeral_redaction_sha256,
  }).toStrictEqual({ checked: undefined, capabilities: undefined });
});
