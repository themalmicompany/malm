import { expect } from 'vitest';
import { createHash } from 'node:crypto';
import { v4 as randomUUID } from 'uuid';
import { Readable } from 'node:stream';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import { canonicalJson, toJsonValue, ObjectStoreError } from '@malm/contracts';
import { sql } from 'drizzle-orm';
import {
  executionSchema,
  executionTrialPageSchema,
  resultCaptureManifestSchema,
  runRecordSchema,
  gradeSchema,
  evaluationSchema,
  sealTrialSelection,
} from '@malm/eval-contracts';
import { verifyLargeSubmission } from './downloads.submission.ts';
import type {
  DownloadRehearsal,
  TrialCheckpoint,
  TrialDownloadSession,
} from './downloads.session.ts';

const expectGradingImmutable = async (input: DownloadRehearsal, manifest: TrialCheckpoint) => {
  const gradingProbe = openDatabase(input.migration_database_url);
  try {
    await expect(
      gradingProbe.execute(
        sql`UPDATE malm.attempts SET capture=jsonb_set(capture,'{outcome}','{"verdict":"passed"}'::jsonb) WHERE org_id=${manifest.org_id} AND execution_id=${manifest.execution_id} AND trial_id=${manifest.trial_id} AND attempt=${manifest.attempt}`,
      ),
    ).rejects.toMatchObject({ cause: { message: 'CONTROLLER_GRADING_IMMUTABLE' } });
  } finally {
    await gradingProbe.$client.end();
  }
};

/** Stalls a staging upload mid-body, reads and cancels meanwhile, then proves the upload is refused. */
const probeTransferIntegrity = async (
  session: TrialDownloadSession,
  transfer: { kind: 'corrupt' | 'partial'; payload: Buffer },
) => {
  const { input, origin, key, root, hash, request, store } = session;
  const { kind, payload } = transfer;
  const gate = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  const stream = Readable.from(
    (async function* () {
      yield payload.subarray(0, 128 * 1024);
      started.resolve(undefined);
      await gate.promise;
      if (kind === 'corrupt') {
        const tail = Buffer.from(payload.subarray(128 * 1024));
        tail[tail.length - 1] = 43;
        yield tail;
      }
    })(),
  );
  const probe = `${root.replace('/v1/', '').replace('/evals/', '/evaluations/')}/integrity-probes/${randomUUID()}`;
  const reference = {
    bucket: input.bucket,
    key: probe + '/staging/bytes',
    bytes: payload.length,
    sha256: createHash('sha256').update(payload).digest('hex'),
  };
  const writing = store.writeStaging(reference, stream).then(
    () => null,
    (error: unknown) => error,
  );
  try {
    await Promise.race([
      started.promise,
      writing.then(() => {
        throw new Error('Staging failed before its partial body could be inspected.');
      }),
    ]);
    expect((await request(root)).status).toBe(200);
    const cancellation = await fetch(origin + root + '/cancel', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key },
      signal: AbortSignal.timeout(15000),
    });
    expect(cancellation.status).toBe(200);
    // This retained execution is terminal; cancellation must not create new work.
    expect(executionSchema.parse(await cancellation.json()).status).toBe('completed');
  } finally {
    gate.resolve(undefined);
  }
  const failure = await writing;
  expect.assert(failure instanceof ObjectStoreError);
  expect(failure.code).toBe(kind === 'corrupt' ? 'object_hash_mismatch' : 'object_size_mismatch');
  await expect(
    store.seal({ ...reference, key: probe + '/objects/bytes' }, reference.key),
  ).rejects.toMatchObject({ code: 'object_not_found' });
  const unchanged = await request(root + '/checkpoint');
  expect(unchanged.status).toBe(200);
  expect(
    canonicalJson(toJsonValue(resultCaptureManifestSchema.parse(await unchanged.json()))).hash,
  ).toBe(hash);
  return failure.code;
};

const watchCompletedExecution = async (session: TrialDownloadSession) => {
  const watched = await session.cli(['execution', 'watch', ...session.ids, '--once', '--details']);
  expect.assert(watched && typeof watched === 'object' && !Array.isArray(watched));
  const execution = executionSchema.parse(watched['execution']);
  expect(execution.worker_id).toBeNull();
  expect(execution.status).toBe('completed');
  expect(execution.progress).toStrictEqual({
    total: 1,
    queued: 0,
    preparing: 0,
    running: 0,
    finalizing: 0,
    stopping: 0,
    completed: 1,
    failed: 0,
    cancelled: 0,
    unknown: 0,
    retained: 0,
    ...(execution.selection_manifest
      ? {
          requested_concurrency: execution.config_snapshot.settings.concurrency,
          effective_concurrency: 1,
          admitted_pending: 0,
          materialized: 1,
        }
      : {}),
  });
  return execution;
};

const verifyLargePreview = async (
  session: TrialDownloadSession,
  manifest: TrialCheckpoint,
  execution: ReturnType<typeof executionSchema.parse>,
) => {
  const { origin, key, cli } = session;
  const created = await fetch(origin + `/v1/orgs/${manifest.org_id}/evaluations`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Large preview compatibility fixture',
      config: {
        ...execution.config_snapshot,
        settings: { repetitions: 1000, concurrency: 50 },
      },
    }),
    signal: AbortSignal.timeout(15000),
  });
  expect(created.status).toBe(201);
  const definition = evaluationSchema.parse(await created.json());
  const preview = await cli(['eval', 'execute', '--evaluation', definition.id, '--dry-run']);
  expect(preview).toStrictEqual({
    evaluation_id: definition.id,
    organization_id: manifest.org_id,
    dry_run: true,
    revision: 1,
    inputs_ready: false,
    requested_concurrency: 50,
    effective_concurrency: 1,
    trial_allowance: 16,
    trial_count: 1000,
    selection_manifest: sealTrialSelection(definition.config),
    trials: Array.from({ length: 64 }, (_, index) => ({
      trial_id: `scenario-0-coding-agent-0-repeat-${String(index + 1)}`,
      scenario_id: definition.config.scenarios[0]?.id,
      coding_agent_index: 0,
      repetition: index + 1,
      attempt: 1,
    })),
  });
  return preview;
};

const inspectTrialDownload = async (
  directory: string,
  manifest: TrialCheckpoint,
  expectedVerdict: DownloadRehearsal['expected_verdict'],
) => {
  for (const file of manifest.files) {
    const body = await readFile(join(directory, file.path));
    expect(body.length).toBe(file.bytes);
    expect(createHash('sha256').update(body).digest('hex')).toBe(file.sha256);
  }
  const native = runRecordSchema.parse(
    JSON.parse(await readFile(join(directory, 'execution.json'), 'utf8')),
  );
  expect(native.status).toBe('completed');
  const selected = manifest.attempts[0];
  expect.assert(selected?.grade);
  const grade = gradeSchema.parse(
    JSON.parse(await readFile(join(directory, selected.grade), 'utf8')),
  );
  expect(grade.basis?.task_outcome).toBe('completed');
  expect.assert(
    grade.checks.findings.length > 0 &&
      grade.checks.findings.every((item) => ['pass', 'fail'].includes(item.verdict)),
  );
  expect(grade.checks.findings.some((item) => item.verdict === 'fail')).toBe(
    expectedVerdict === 'failed',
  );
  const report = manifest.files.find((file) => file.path.endsWith('/report.html'));
  expect.assert(report);
  expect.assert((await readFile(join(directory, report.path), 'utf8')).includes('<html'));
};

/** Downloads the current and the historical attempt with the packaged CLI and inspects both. */
const verifyTrialDownloads = async (session: TrialDownloadSession, manifest: TrialCheckpoint) => {
  const { input, ids, cli } = session;
  const output = join(input.output, 'download');
  const downloaded = await cli(['execution', 'download', ...ids, '--output', output]);
  const historicalOutput = join(input.output, 'historical');
  await cli([
    'execution',
    'download',
    ...ids,
    '--trial',
    manifest.trial_id,
    '--attempt',
    String(manifest.attempt),
    '--output',
    historicalOutput,
  ]);
  for (const directory of [output, historicalOutput]) {
    await inspectTrialDownload(directory, manifest, input.expected_verdict);
  }
  return downloaded;
};

const verifyTrialListing = async (session: TrialDownloadSession, manifest: TrialCheckpoint) => {
  const { ids, cli } = session;
  const trials = executionTrialPageSchema.parse(
    await cli(['execution', 'trials', ...ids, '--limit', '1']),
  );
  expect(trials.items[0]?.trial_id).toBe(manifest.trial_id);
  expect(trials.next_cursor).toBe(null);
  const empty = executionTrialPageSchema.parse(
    await cli(['execution', 'trials', ...ids, '--cursor', manifest.trial_id]),
  );
  expect(empty.items).toStrictEqual([]);
  return trials;
};

/** Rehearses reads, integrity probes, previews, downloads and a large submission of one trial checkpoint. */
export const verifyTrialDownload = async (
  session: TrialDownloadSession,
  manifest: TrialCheckpoint,
) => {
  const { input, ids, root, hash, request, cli, state } = session;
  const historical = await request(
    `${root}/trials/${manifest.trial_id}/attempts/${String(manifest.attempt)}/checkpoint`,
  );
  expect(historical.status).toBe(200);
  expect(
    canonicalJson(toJsonValue(resultCaptureManifestSchema.parse(await historical.json()))).hash,
  ).toBe(hash);
  await expectGradingImmutable(input, manifest);
  const integrity: string[] = [];
  const payload = Buffer.alloc(256 * 1024, 42);
  for (const kind of ['corrupt', 'partial'] as const) {
    integrity.push(await probeTransferIntegrity(session, { kind, payload }));
  }
  const execution = await watchCompletedExecution(session);
  const trials = await verifyTrialListing(session, manifest);
  const results = await cli(
    ['execution', 'results', ...ids, '--check'],
    input.expected_verdict === 'failed' ? 2 : 0,
  );
  expect.assert(results && typeof results === 'object' && !Array.isArray(results));
  expect(results['verdict']).toBe(input.expected_verdict);
  expect(execution.config_snapshot.scenarios).toHaveLength(1);
  expect(execution.config_snapshot.agents).toHaveLength(1);
  const preview = await verifyLargePreview(session, manifest, execution);
  const downloaded = await verifyTrialDownloads(session, manifest);
  const submitted = await verifyLargeSubmission(session, execution);
  const evidence = {
    protocol: 'native_controller_download_v1',
    manifest_sha256: hash,
    api_live_http: true,
    packaged_cli: true,
    post_storage_restart: true,
    synthetic_api_key_verifier: true,
    current_and_historical_downloads_verified: true,
    transfer_integrity_failures: integrity,
    api_reads_and_terminal_cancel_during_upload: true,
    read_rate_limit_waits: state.readRateLimitWaits,
    additive_migrations_replayed_safely: true,
    large_matrix_packaged_cli_preview: preview,
    large_matrix_packaged_cli_submission: submitted,
    large_submission_request_replay_verified: true,
    large_submission_native_execution_verified: false,
    graded_results: results,
    download: downloaded,
    progress: execution.progress,
    trials,
  };
  await writeFile(
    join(input.output, 'verification.json'),
    JSON.stringify(evidence, null, 2) + '\n',
    {
      mode: 0o600,
      flag: 'wx',
    },
  );
  console.log(
    JSON.stringify({
      evidence: join(input.output, 'verification.json'),
      files: manifest.files.length,
      manifest_sha256: hash,
    }),
  );
};
