import { expect } from 'vitest';
import { createHash } from 'node:crypto';
import { v4 as randomUUID } from 'uuid';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openDatabase, type Database } from '../../apps/api/src/database/connection.ts';
import { apiErrorResponseSchema } from '@malm/contracts';
import { sql } from 'drizzle-orm';
import { executionSchema, sealTrialSelection, hostedEvalConfigSchema } from '@malm/eval-contracts';
import { cliSubmissionResultSchema } from './downloads.schema.ts';
import { evalLockSchema } from '../../apps/cli/src/api-client/evals/setup/setup.schema.ts';
import { submissionReceiptSchema } from '../../apps/cli/src/api-client/evals/submission/submission.schema.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import type { TrialDownloadSession } from './downloads.session.ts';

type Execution = ReturnType<typeof executionSchema.parse>;
type LargeOrganization = { org: string; key: string; identity: { id: string } };

/** Writes the fixture CLI and a large evaluation config into a fresh CLI home and sets it up. */
const setUpLargeEvaluation = async (
  session: TrialDownloadSession,
  execution: Execution,
  largeOrg: string,
) => {
  const { state, cli } = session;
  const cliHome = state.cliHome;
  await mkdir(join(cliHome, 'fixture'), { mode: 0o700, recursive: true });
  expect(execution.config_snapshot.source).toStrictEqual({
    kind: 'local',
    path: 'fixture/fixture-cli.mjs',
  });
  const source = await readFile(resolve('.local/kubernetes/fixture-dist/fixture-cli.mjs'));
  await writeFile(join(cliHome, 'fixture/fixture-cli.mjs'), source, {
    flag: 'wx',
    mode: 0o700,
  });
  const configPath = join(cliHome, 'eval.json');
  await writeFile(
    configPath,
    JSON.stringify({
      ...execution.config_snapshot,
      settings: { repetitions: 100, concurrency: 50 },
      evaluation_id: undefined,
    }),
    { flag: 'wx', mode: 0o600 },
  );
  await cli(['eval', 'setup', 'large-submission-fixture', '--config', configPath]);
  const setupLock = evalLockSchema.parse(
    JSON.parse(await readFile(join(cliHome, '.malm', 'eval.lock.json'), 'utf8')),
  );
  const setup = setupLock.entries.find((entry) => entry.organization_id === largeOrg);
  expect.assert(setup);
  expect(setup.files).toStrictEqual([
    {
      path: 'fixture/fixture-cli.mjs',
      bytes: source.byteLength,
      sha256: createHash('sha256').update(source).digest('hex'),
    },
  ]);
  expect(setup.organization_id).toBe(largeOrg);
  return { setup, configPath };
};

const expectQueuedProgress = async (
  session: TrialDownloadSession,
  large: LargeOrganization,
  accepted: Execution,
) => {
  const { key, request } = session;
  const path = `/v1/orgs/${large.org}/executions`;
  expect((await request(path + '/' + accepted.id, key)).status).toBe(404);
  const queued = executionSchema.parse(
    await (await request(path + '/' + accepted.id, large.key)).json(),
  );
  expect(queued.progress).toStrictEqual({
    total: 100,
    queued: 100,
    preparing: 0,
    running: 0,
    finalizing: 0,
    stopping: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    unknown: 0,
    retained: 0,
    requested_concurrency: 50,
    effective_concurrency: 50,
    admitted_pending: 0,
    materialized: 0,
  });
};

/** Replays the accepted request, refuses a conflicting one and proves nothing was materialized. */
const expectReplayedRequest = async (
  session: TrialDownloadSession,
  large: LargeOrganization & { admin: Database },
  submission: {
    accepted: Execution;
    request: ReturnType<typeof submissionReceiptSchema.parse>['request'];
  },
) => {
  const { origin } = session;
  const { accepted } = submission;
  const path = `/v1/orgs/${large.org}/executions`;
  const post = (body: typeof submission.request) =>
    fetch(origin + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + large.key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  const replay = await post(submission.request);
  expect(replay.status).toBe(202);
  expect(executionSchema.parse(await replay.json())).toStrictEqual(accepted);
  const conflict = await post({
    ...submission.request,
    trials: ['scenario-0-coding-agent-0-repeat-1'],
  });
  expect(conflict.status).toBe(409);
  expect(apiErrorResponseSchema.parse(await conflict.json()).error.code).toBe(
    'EXECUTION_REQUEST_CONFLICT',
  );
  expect(
    (
      await large.admin.execute(
        sql`SELECT e.materialized_count::int,e.is_materialized AS materialization_complete,COALESCE(s.reserved_bytes,0)::text AS output_reserved_bytes,COALESCE(s.reserved_operations,0)::text AS output_reserved_operations,(SELECT count(*)::int FROM malm.attempts WHERE execution_id=e.id) AS attempt_rows FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${large.org} AND e.id=${accepted.id}`,
      )
    ).rows,
  ).toStrictEqual([
    {
      materialized_count: 0,
      materialization_complete: false,
      output_reserved_bytes: '0',
      output_reserved_operations: '0',
      attempt_rows: 0,
    },
  ]);
};

/** Submits a large matrix for a second organization with the packaged CLI and checks it stays queued. */
export const verifyLargeSubmission = async (
  session: TrialDownloadSession,
  execution: Execution,
) => {
  const { input, root, request, cli, state, identities, identity } = session;
  const largeOrg = randomUUID(),
    largeKey = 'malm_' + randomUUID(),
    largeIdentity = {
      ...identity,
      id: 'fixture-key-' + randomUUID(),
      subject: largeOrg,
    };
  identities.set(largeKey, largeIdentity);
  const admin = openDatabase(input.migration_database_url);
  try {
    await enrollOrganization(admin, largeOrg, 'Large submission fixture');
    state.cliHome = join(input.output, 'submission');
    state.cliCredential = largeKey;
    const { setup, configPath } = await setUpLargeEvaluation(session, execution, largeOrg);
    expect((await request(root, largeKey)).status).toBe(404);
    const submitted = cliSubmissionResultSchema.parse(
      await cli(['eval', 'execute', '--evaluation', setup.evaluation_id]),
    );
    const saved = submissionReceiptSchema.parse(
      JSON.parse(await readFile(submitted.receipt_path, 'utf8')),
    );
    const frozen = hostedEvalConfigSchema.parse({
      ...JSON.parse(await readFile(configPath, 'utf8')),
      evaluation_id: setup.evaluation_id,
    });
    const accepted = submitted.execution;
    expect(accepted).toStrictEqual({
      id: saved.execution_id,
      org_id: largeOrg,
      evaluation_id: setup.evaluation_id,
      config_snapshot: frozen,
      input_manifest: setup.input_reference,
      selected_trials: [],
      selection_manifest: sealTrialSelection(frozen),
      status: 'queued',
      work_request: {
        request_id: saved.request.request_id,
        request_hash: saved.request_sha256,
        action: 'execute',
        action_revision: 1,
        state: 'queued',
        requested_by: { kind: 'api-key', id: largeIdentity.id },
        requested_at: accepted.work_request.requested_at,
        traceparent: accepted.work_request.traceparent,
      },
      resources: {
        concurrency: 50,
        cpu_millis: 1000,
        memory_mib: 1792,
        disk_mib: 1024,
        pids: 256,
        timeout_seconds: 120,
      },
      worker_id: null,
      owner_epoch: 0,
      cancel_requested_at: null,
      created_at: accepted.created_at,
      updated_at: accepted.created_at,
    });
    const large = { org: largeOrg, key: largeKey, identity: largeIdentity };
    await expectQueuedProgress(session, large, accepted);
    await expectReplayedRequest(session, { ...large, admin }, { accepted, request: saved.request });
    return submitted;
  } finally {
    await admin.$client.end();
  }
};
