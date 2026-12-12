import { expect } from 'vitest';
import { createHash } from 'node:crypto';
import { v4 as randomUUID } from 'uuid';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerResultPageResponseSchema,
  controllerResultPageSchema,
  resultCaptureManifestSchema,
} from '@malm/eval-contracts';
import { controllerDownloadReceiptSchema } from './downloads.schema.ts';
import { verifyControllerSavedActions } from './saved-actions.ts';
import { verifyControllerSavedReview } from './saved-judge.ts';
import { verifyControllerThroughput } from './throughput.ts';
import { verifyRerunAdmission } from './downloads.rerun.ts';
import {
  inspectPassingNativeDownload,
  throughputFixture,
  type DownloadRehearsal,
  type DownloadSession,
  type ExecutionCheckpoint,
  type ResultPageEntry,
} from './downloads.session.ts';

/** Follows every result page from the checkpoint and collects the entries whose task may have started. */
const walkResultPages = async (session: DownloadSession, manifest: ExecutionCheckpoint) => {
  const { root, hash, request } = session;
  const nativeEntries: ResultPageEntry[] = [];
  let ref = manifest.result_pages,
    entries = 0,
    pages = 0;
  while (ref) {
    const cursor = Buffer.from(canonicalJson(toJsonValue(ref)).bytes).toString('base64url');
    const response = await request(`${root}/result-pages?baseline=${hash}&cursor=${cursor}`);
    expect(response.status).toBe(200);
    const result = controllerResultPageResponseSchema.parse(await response.json());
    expect(result.checkpoint_sha256).toBe(hash);
    expect.assert(result.page);
    const encoded = canonicalJson(toJsonValue(result.page));
    expect({ bytes: encoded.bytes.length, sha256: encoded.hash }).toStrictEqual({
      bytes: ref.bytes,
      sha256: ref.sha256,
    });
    for (const entry of result.page.entries) {
      expect(entry.ordinal).toBe(entries++);
      if (entry.task_may_have_started) {
        expect.assert(entry.checkpoint);
        nativeEntries.push(entry);
      } else {
        expect(entry.checkpoint).toBe(null);
      }
    }
    ref = result.page.next;
    pages++;
  }
  expect({ entries, pages }).toStrictEqual({
    entries: manifest.result_entries,
    pages: Math.ceil(manifest.result_entries / 100),
  });
  return { nativeEntries, entries, pages };
};

const expectHistoricalReport = async (
  session: DownloadSession,
  original: ExecutionCheckpoint,
  historicalParent: string,
) => {
  const artifact = await session.request(
    `${session.root}/artifacts/0?baseline=${historicalParent}`,
  );
  expect(artifact.status).toBe(200);
  const bytes = Buffer.from(await artifact.arrayBuffer());
  expect({
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }).toStrictEqual({ bytes: original.files[0]?.bytes, sha256: original.files[0]?.sha256 });
  expect(bytes.toString()).toBe(original.inline_report_html);
};

/** Reads the previous revision through its baseline and returns its hash, or null without one. */
const verifyHistoricalParent = async (session: DownloadSession, manifest: ExecutionCheckpoint) => {
  const { input, root, hash, request } = session;
  if (!input.historical_parent) {
    return null;
  }
  const original = input.historical_parent;
  const historicalParent = canonicalJson(toJsonValue(original)).hash;
  expect(historicalParent).not.toBe(hash);
  expect({
    org: original.org_id,
    evaluation: original.evaluation_id,
    execution: original.execution_id,
    revision: original.action_revision + 1,
  }).toStrictEqual({
    org: manifest.org_id,
    evaluation: manifest.evaluation_id,
    execution: manifest.execution_id,
    revision: manifest.action_revision,
  });
  const checkpoint = await request(`${root}/checkpoint?baseline=${historicalParent}`);
  expect(checkpoint.status).toBe(200);
  expect(
    canonicalJson(toJsonValue(resultCaptureManifestSchema.parse(await checkpoint.json()))).hash,
  ).toBe(historicalParent);
  const pageResponse = await request(`${root}/result-pages?baseline=${historicalParent}`);
  expect(pageResponse.status).toBe(200);
  const page = controllerResultPageResponseSchema.parse(await pageResponse.json());
  expect(page.checkpoint_sha256).toBe(historicalParent);
  expect(page.page?.request_id).toBe(original.request_id);
  if (!input.resume_saved_receipt) {
    expect(page.page?.entries[0]?.attempt).toBe(1);
  }
  await expectHistoricalReport(session, original, historicalParent);
  return historicalParent;
};

const parentResultsExit = (verdict: DownloadRehearsal['expected_verdict']) =>
  verdict === 'passed' ? 0 : verdict === 'failed' ? 2 : 3;

const verifyParentResults = async (session: DownloadSession, manifest: ExecutionCheckpoint) => {
  const { input, ids, cli } = session;
  const results = await cli(
    ['execution', 'results', ...ids, '--check'],
    parentResultsExit(input.expected_verdict),
  );
  expect.assert(results && typeof results === 'object' && !Array.isArray(results));
  expect(results['verdict']).toBe(input.expected_verdict);
  expect(results['grading']).toStrictEqual(
    manifest.grading ?? {
      total: manifest.progress.total,
      passed: 0,
      failed: 0,
      incomplete: manifest.progress.total,
    },
  );
  return results;
};

const expectSavedResultPages = async (output: string, manifest: ExecutionCheckpoint) => {
  let savedEntries = 0;
  for (const file of await readdir(join(output, 'result-pages'))) {
    const page = controllerResultPageSchema.parse(
      JSON.parse(await readFile(join(output, 'result-pages', file), 'utf8')),
    );
    savedEntries += page.entries.length;
  }
  expect(savedEntries).toBe(manifest.result_entries);
};

/** Downloads the parent execution with the packaged CLI and checks every saved file. */
const verifyParentFiles = async (
  session: DownloadSession,
  manifest: ExecutionCheckpoint,
  nativeEntries: ResultPageEntry[],
) => {
  const { input, ids, hash, cli } = session;
  const output = join(input.output, 'parent-download');
  const downloaded = await cli(['execution', 'download', ...ids, '--output', output]);
  const receipt = controllerDownloadReceiptSchema.parse(
    JSON.parse(await readFile(join(output, '.malm-download.json'), 'utf8')),
  );
  const saved = await readFile(join(output, receipt.execution_summary_path ?? 'report.html'));
  expect({
    bytes: saved.length,
    sha256: createHash('sha256').update(saved).digest('hex'),
  }).toStrictEqual({ bytes: manifest.files[0]?.bytes, sha256: manifest.files[0]?.sha256 });
  expect(saved.toString()).toBe(manifest.inline_report_html);
  if (manifest.result_entries > 1 && nativeEntries.length > 0) {
    const report = await readFile(join(output, 'report.html'), 'utf8');
    expect(report).toContain('<caption>Selected trials</caption>');
    expect(report).toContain(`href="trial-results/${String(nativeEntries[0]?.ordinal)}/"`);
  }
  expect(receipt.complete).toBe(true);
  expect(canonicalJson(toJsonValue(receipt.manifest)).hash).toBe(hash);
  await expectSavedResultPages(output, manifest);
  for (const entry of nativeEntries) {
    expect.assert(entry.checkpoint);
    await inspectPassingNativeDownload(
      join(output, 'trial-results', String(entry.ordinal)),
      entry.checkpoint.sha256,
    );
  }
  return downloaded;
};

const writeThroughputEvidence = async (
  session: DownloadSession,
  manifest: ExecutionCheckpoint,
  source: string,
) => {
  const { input, root, cli, request } = session;
  expect(throughputFixture).toBe(true);
  const measured = await verifyControllerThroughput({
    database: input.migration_database_url,
    manifest,
    output: input.output,
    root,
    source,
    cli,
    get: request,
    inspectNative: inspectPassingNativeDownload,
  });
  await writeFile(
    join(input.output, 'verification.json'),
    JSON.stringify(
      {
        protocol: 'controller_throughput_v1',
        packaged_cli: true,
        api_live_http: true,
        synthetic_api_key_verifier: true,
        post_storage_restart: input.post_storage_restart,
        ...measured,
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600, flag: 'wx' },
  );
};

const runSavedActions = async (session: DownloadSession, manifest: ExecutionCheckpoint) => {
  const { input, origin, key, root, ids, cli, request } = session;
  return input.saved_actions
    ? await (input.saved_judge ? verifyControllerSavedReview : verifyControllerSavedActions)({
        database: input.migration_database_url,
        output: input.output,
        manifest,
        root,
        ids,
        resumeReceipt: input.resume_saved_receipt,
        previous: input.historical_parent,
        faultControl: input.saved_fault_control,
        faultMode: input.saved_fault,
        savedRowsBefore: input.saved_rows_before,
        cli,
        get: request,
        post: (path, body) =>
          fetch(origin + path, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000),
          }),
      })
    : [];
};

/** Rehearses reads, downloads and the optional saved, rerun and throughput actions of a parent execution. */
export const verifyParentDownload = async (
  session: DownloadSession,
  manifest: ExecutionCheckpoint,
) => {
  const { input, root, hash, request, state } = session;
  expect(manifest.progress.total).toBeLessThanOrEqual(1000);
  const { nativeEntries, entries, pages } = await walkResultPages(session, manifest);
  const historicalParent = await verifyHistoricalParent(session, manifest);
  const invalid = Buffer.from(
    JSON.stringify({ key: `orgs/${randomUUID()}/page`, bytes: 1, sha256: 'a'.repeat(64) }),
  ).toString('base64url');
  expect((await request(`${root}/result-pages?cursor=${invalid}`)).status).toBe(404);
  expect((await request(`${root}/result-pages?cursor=!`)).status).toBe(400);
  const results = await verifyParentResults(session, manifest);
  const downloaded = await verifyParentFiles(session, manifest, nativeEntries);
  if (input.throughput_source) {
    await writeThroughputEvidence(session, manifest, input.throughput_source);
    return;
  }
  const savedActions = await runSavedActions(session, manifest);
  const { rerunAdmission, rerunManifest } =
    input.rerun_admission || input.native_rerun
      ? await verifyRerunAdmission(session, { manifest, nativeEntries })
      : { rerunAdmission: null, rerunManifest: null };
  const evidence = {
    protocol: 'controller_parent_download_v1',
    manifest_sha256: hash,
    api_live_http: true,
    packaged_cli: true,
    post_storage_restart: input.post_storage_restart,
    synthetic_api_key_verifier: true,
    actual_r2_verified: false,
    entries,
    pages,
    results,
    download: downloaded,
    read_rate_limit_waits: state.readRateLimitWaits,
    rerun_admission: rerunAdmission,
    historical_parent_sha256: historicalParent,
    rerun_manifest: rerunManifest,
    native_downloads: nativeEntries.length,
    ...(savedActions.length ? { saved_actions: savedActions } : {}),
  };
  await writeFile(
    join(input.output, 'verification.json'),
    JSON.stringify(evidence, null, 2) + '\n',
    {
      mode: 0o600,
      flag: 'wx',
    },
  );
};
