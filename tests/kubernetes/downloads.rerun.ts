import { expect } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, toJsonValue, apiErrorResponseSchema } from '@malm/contracts';
import { sql } from 'drizzle-orm';
import {
  controllerResultPageResponseSchema,
  executionSchema,
  resultCaptureManifestSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { openDatabase, type Database } from '../../apps/api/src/database/connection.ts';
import {
  cliSavedSubmissionResultSchema,
  controllerDownloadReceiptSchema,
} from './downloads.schema.ts';
import { savedActionReceiptSchema } from '../../apps/cli/src/api-client/evals/saved/saved.schema.ts';
import {
  inspectPassingNativeDownload,
  type DownloadSession,
  type ExecutionCheckpoint,
  type ResultPageEntry,
} from './downloads.session.ts';

/** The admitted rerun and the database state it must leave untouched. */
type RerunAdmission = {
  manifest: ExecutionCheckpoint;
  nativeEntries: ResultPageEntry[];
  admin: Database;
  trial: string;
  saved: z.infer<typeof savedActionReceiptSchema>;
  snapshot: () => Promise<{ rows: unknown[] }>;
  before: unknown[];
};

const expectCurrentRequest = async (admin: Database, manifest: ExecutionCheckpoint) => {
  expect(
    (
      await admin.execute(sql`SELECT r.request->>'request_id' AS request_id,
                (r.request->>'action_revision')::int AS action_revision,
                (SELECT count(*)::int FROM malm.attempts a WHERE a.org_id=e.org_id AND a.execution_id=e.id) AS attempts
                FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id WHERE e.org_id=${manifest.org_id} AND e.id=${manifest.execution_id}`)
    ).rows,
  ).toStrictEqual([
    {
      request_id: manifest.request_id,
      action_revision: manifest.action_revision,
      attempts: manifest.result_entries,
    },
  ]);
};

const expectReleasedRerunAttempt = async (session: DownloadSession, rerun: RerunAdmission) => {
  const { manifest, admin, saved } = rerun;
  expect(
    (
      await admin.execute(
        sql`SELECT status,retention_state,released_at IS NOT NULL AS released,sandbox->'detail'->>'node_name' AS node FROM malm.attempts WHERE org_id=${manifest.org_id} AND execution_id=${manifest.execution_id} AND request_id=${saved.request.request_id}`,
      )
    ).rows,
  ).toStrictEqual([
    {
      status: 'completed',
      retention_state: 'released',
      released: true,
      node: session.input.rerun_node,
    },
  ]);
};

/** Downloads the original attempt and the rerun and checks both pass. */
const expectRerunDownloads = async (
  session: DownloadSession,
  rerun: RerunAdmission,
  rerunManifest: z.infer<typeof resultCaptureManifestSchema>,
) => {
  const { input, ids, root, hash, request, cli } = session;
  const { trial, nativeEntries } = rerun;
  const page = controllerResultPageResponseSchema.parse(
    await (await request(root + '/result-pages')).json(),
  );
  expect(
    page.page?.entries.map((entry) => ({
      trial_id: entry.trial_id,
      attempt: entry.attempt,
    })),
  ).toStrictEqual([
    { trial_id: trial, attempt: 2 },
    { trial_id: 'scenario-0-coding-agent-0-repeat-2', attempt: 1 },
  ]);
  await expectReleasedRerunAttempt(session, rerun);
  const rerunOutput = join(input.output, 'rerun-download');
  await cli(['execution', 'download', ...ids, '--output', rerunOutput]);
  const finalReceipt = controllerDownloadReceiptSchema.parse(
    JSON.parse(await readFile(join(rerunOutput, '.malm-download.json'), 'utf8')),
  );
  expect(canonicalJson(toJsonValue(finalReceipt.manifest)).hash).toBe(
    canonicalJson(toJsonValue(rerunManifest)).hash,
  );
  const original = await request(`${root}/checkpoint?baseline=${hash}`);
  expect(original.status).toBe(200);
  expect(
    canonicalJson(toJsonValue(resultCaptureManifestSchema.parse(await original.json()))).hash,
  ).toBe(hash);
  const historicalOutput = join(input.output, 'original-attempt');
  await cli([
    'execution',
    'download',
    ...ids,
    '--trial',
    trial,
    '--attempt',
    '1',
    '--output',
    historicalOutput,
  ]);
  expect.assert(nativeEntries[0]?.checkpoint);
  await inspectPassingNativeDownload(historicalOutput, nativeEntries[0].checkpoint.sha256);
  expect.assert(page.page);
  for (const entry of page.page.entries) {
    expect.assert(entry.checkpoint);
    await inspectPassingNativeDownload(
      join(rerunOutput, 'trial-results', String(entry.ordinal)),
      entry.checkpoint.sha256,
    );
  }
};

/** Watches the native rerun to completion and returns its checkpoint. */
const verifyNativeRerun = async (session: DownloadSession, rerun: RerunAdmission) => {
  const { ids, root, request, cli } = session;
  const { manifest, saved } = rerun;
  const watched: Awaited<ReturnType<typeof cli>> = await cli([
    'execution',
    'watch',
    ...ids,
    '--request',
    saved.request.request_id,
    '--details',
    '--timeout',
    '600',
    '--interval',
    '1',
  ]);
  expect.assert(watched && typeof watched === 'object' && !Array.isArray(watched));
  expect(executionSchema.parse(watched['execution']).status).toBe('completed');
  const response = await request(root + '/checkpoint');
  expect(response.status).toBe(200);
  const rerunManifest = resultCaptureManifestSchema.parse(await response.json());
  expect.assert(
    'protocol' in rerunManifest && rerunManifest.protocol === 'controller_execution_checkpoint_v1',
  );
  expect({
    request: rerunManifest.request_id,
    revision: rerunManifest.action_revision,
    grading: rerunManifest.grading,
  }).toStrictEqual({
    request: saved.request.request_id,
    revision: manifest.action_revision + 1,
    grading: { total: 2, passed: 2, failed: 0, incomplete: 0 },
  });
  await expectRerunDownloads(session, rerun, rerunManifest);
  return rerunManifest;
};

/** Checks the queued rerun, then cancels it without touching the original attempts. */
const verifyQueuedRerun = async (session: DownloadSession, rerun: RerunAdmission) => {
  const { origin, key, ids, root, hash, request, cli } = session;
  const { manifest, admin, trial, saved, snapshot, before } = rerun;
  const current = await request(`${root}/trials/${trial}`);
  expect(current.status).toBe(200);
  const execution = executionSchema.parse(await (await request(root)).json());
  expect(await current.json()).toStrictEqual({
    trial_id: trial,
    scenario_id: execution.config_snapshot.scenarios[0]?.id,
    coding_agent_index: 0,
    repetition: 1,
    attempt: 2,
    status: 'queued',
    retained: false,
    checkpoint: null,
  });
  const previous = await request(`${root}/checkpoint?baseline=${hash}`);
  expect(previous.status).toBe(200);
  expect(
    canonicalJson(toJsonValue(resultCaptureManifestSchema.parse(await previous.json()))).hash,
  ).toBe(hash);
  const checking = await cli(['execution', 'results', ...ids, '--check'], 3);
  expect.assert(checking && typeof checking === 'object' && !Array.isArray(checking));
  expect(checking['verdict']).toBe('incomplete');
  const cancelled = await fetch(origin + root + '/cancel', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(15000),
  });
  expect(cancelled.status).toBe(200);
  expect(executionSchema.parse(await cancelled.json()).status).toBe('cancelled');
  expect((await snapshot()).rows).toStrictEqual(before);
  expect(
    (
      await admin.execute(
        sql`SELECT s.action AS controller_action,count(*) FILTER (WHERE a.controller_id IS NOT NULL)::int AS owned FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id JOIN malm.attempts a ON a.org_id=e.org_id AND a.execution_id=e.id WHERE e.org_id=${manifest.org_id} AND e.id=${manifest.execution_id} AND a.request_id=${saved.request.request_id} GROUP BY s.action`,
      )
    ).rows,
  ).toStrictEqual([{ controller_action: null, owned: 0 }]);
};

/** Admits a rerun with the packaged CLI and proves replay, staleness and attempt accounting. */
const admitRerun = async (
  session: DownloadSession,
  rerun: { manifest: ExecutionCheckpoint; admin: Database; trial: string },
) => {
  const { input, origin, key, ids, root, cli } = session;
  const { manifest, admin, trial } = rerun;
  await cli(['execution', 'rerun', ...ids, '--trial', trial, '--dry-run']);
  const accepted = cliSavedSubmissionResultSchema.parse(
    await cli([
      'execution',
      'rerun',
      ...ids,
      ...(input.resume_rerun_receipt
        ? ['--resume', input.resume_rerun_receipt]
        : ['--trial', trial]),
    ]),
  );
  const saved = savedActionReceiptSchema.parse(
    JSON.parse(await readFile(accepted.receipt_path, 'utf8')),
  );
  expect(accepted.execution.request_id).toBe(saved.request.request_id);
  expect(saved.request.expected_revision).toBe(manifest.action_revision);
  const replays = await Promise.all([
    cli(['execution', 'rerun', ...ids, '--resume', accepted.receipt_path]),
    cli(['execution', 'rerun', ...ids, '--resume', accepted.receipt_path]),
  ]);
  for (const value of replays) {
    const replayed = cliSavedSubmissionResultSchema.parse(value).execution;
    expect(replayed.request_id).toBe(accepted.execution.request_id);
  }
  const stale = await fetch(origin + root + '/rerun', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ ...saved.request, request_id: randomUUID() }),
    signal: AbortSignal.timeout(15000),
  });
  expect(stale.status).toBe(409);
  expect(apiErrorResponseSchema.parse(await stale.json()).error.code).toBe(
    'EXECUTION_RERUN_BASELINE_STALE',
  );
  expect(
    (
      await admin.execute(
        sql`SELECT count(*)::int AS count FROM malm.attempts WHERE org_id=${manifest.org_id} AND execution_id=${manifest.execution_id} AND request_id=${saved.request.request_id}`,
      )
    ).rows,
  ).toStrictEqual([{ count: 1 }]);
  return saved;
};

/** Admits one trial rerun, then follows it natively or cancels it while queued. */
export const verifyRerunAdmission = async (
  session: DownloadSession,
  parent: { manifest: ExecutionCheckpoint; nativeEntries: ResultPageEntry[] },
) => {
  const { input } = session;
  const { manifest } = parent;
  expect.assert(manifest.preparation_sha256);
  const trial = 'scenario-0-coding-agent-0-repeat-1';
  const admin = openDatabase(input.migration_database_url);
  const snapshot = () =>
    admin.execute(sql`SELECT s.prepared_image,s.preparation,
            (SELECT md5(string_agg(to_jsonb(a)::text,'' ORDER BY a.trial_id,a.attempt)) FROM malm.attempts a WHERE a.org_id=e.org_id AND a.execution_id=e.id AND a.attempt=1) AS original_attempts
            FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${manifest.org_id} AND e.id=${manifest.execution_id}`);
  try {
    const before = (await snapshot()).rows;
    if (input.native_rerun) {
      await expectCurrentRequest(admin, manifest);
    }
    const saved = await admitRerun(session, { manifest, admin, trial });
    const rerun = { ...parent, admin, trial, saved, snapshot, before };
    let rerunManifest: z.infer<typeof resultCaptureManifestSchema> | null = null;
    if (input.native_rerun) {
      rerunManifest = await verifyNativeRerun(session, rerun);
    } else {
      await verifyQueuedRerun(session, rerun);
    }
    expect((await snapshot()).rows).toStrictEqual(before);
    return {
      rerunAdmission: {
        request_id: saved.request.request_id,
        action_revision: saved.request.expected_revision + 1,
      },
      rerunManifest,
    };
  } finally {
    await admin.$client.end();
  }
};
