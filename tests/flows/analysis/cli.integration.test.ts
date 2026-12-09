import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import { expect, test } from 'vitest';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import {
  analysisRequestSchema,
  analysisStatusSchema,
  analysisCheckpointSchema,
} from '@malm/eval-contracts';
import { previewAnalysis } from '../../../apps/api/src/evals/analysis/admission.ts';
import { analysisFixture } from './analysis.fixture.ts';
import { analysisReceiptSchema } from '../../../apps/cli/src/api-client/evals/analysis/analysis.schema.ts';

test('built API-only CLI previews, replays a lost acknowledgement and verifies private downloads without extra POSTs', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'malm-analysis-cli-')));
  const fixture = await analysisFixture(root),
    preview = previewAnalysis(fixture.source, 0);
  const inventory = {
    source_sha256: fixture.source.checkpoint.sha256,
    captured_attempts: 1,
    unavailable_attempts: 0,
    files: fixture.files.length,
    bytes: fixture.files.reduce((total, file) => total + file.bytes, 0),
    sha256: 'e'.repeat(64),
    unavailable: [],
  };
  let submitted: ReturnType<typeof analysisRequestSchema.parse> | undefined;
  let analysisId: string | undefined;
  let posts = 0,
    loseResponse = true,
    completed = false,
    corrupt = false,
    sawViewHeader = false,
    olderApi = false;
  const previews: string[] = [];
  const readyTrial = fixture.input.trials[0]?.entry;
  if (!readyTrial) {
    throw new Error('Fixture analysis trial missing.');
  }
  const readyTrials = [
    {
      trial_id: readyTrial.trial_id,
      attempt: readyTrial.attempt,
      checkpoint_sha256: fixture.native.hash,
      grading_checkpoint_sha256: null,
    },
  ];
  const readySelection = {
    source: 'ready' as const,
    selected: 1,
    total: preview.trial_count,
    sha256: canonicalJson(toJsonValue(readyTrials)).hash,
    trials: readyTrials,
    unavailable: [],
  };
  const readyPreview = {
    ...preview,
    baseline_sha256: readySelection.sha256,
    ready_selection: readySelection,
  };
  const report = '<!doctype html><html lang="en"><body>Saved analysis fixture</body></html>';
  const file = {
    path: 'report.html',
    sha256: sha256(Buffer.from(report)),
    bytes: Buffer.byteLength(report),
  };
  const manifest = () =>
    analysisCheckpointSchema.parse({
      protocol: 'evaluation_analysis_v1',
      org_id: fixture.org,
      evaluation_id: fixture.evaluation,
      execution_id: fixture.execution,
      analysis_id: analysisId,
      source_request_id: fixture.source.manifest.request_id,
      source_sha256: fixture.source.checkpoint.sha256,
      input_sha256: 'b'.repeat(64),
      settings_sha256: preview.settings_sha256,
      status: 'completed',
      files: [file],
    });
  const status = () => {
    const output = completed ? canonicalJson(toJsonValue(manifest())) : null;
    return analysisStatusSchema.parse({
      id: analysisId,
      evaluation_id: fixture.evaluation,
      execution_id: fixture.execution,
      source_request_id: fixture.source.manifest.request_id,
      source_sha256: submitted?.baseline_sha256 ?? fixture.source.checkpoint.sha256,
      is_source_current: true,
      is_settings_current: true,
      settings_sha256: preview.settings_sha256,
      reviewer: preview.reviewer,
      status: completed ? 'completed' : 'queued',
      created_at: '2026-11-04T10:00:00.000Z',
      updated_at: '2026-11-04T10:00:00.000Z',
      finished_at: completed ? '2026-11-04T10:01:00.000Z' : null,
      cancel_requested_at: null,
      released_at: completed ? '2026-11-04T10:01:00.000Z' : null,
      message: null,
      reused_analysis_id: null,
      output: output
        ? { key: `fixture/${output.hash}`, bytes: output.bytes.length, sha256: output.hash }
        : null,
    });
  };
  const viewUrl = () =>
    `https://reports.malmhq.com/orgs/org_fixture/evaluations/${fixture.evaluation}/executions/${fixture.execution}/analyses/${String(analysisId)}`;
  const previewBody = (url: string) => {
    const query = new URL(url, 'http://fixture').searchParams;
    if (query.get('source') === 'ready') {
      return readyPreview;
    }
    return query.get('include_inventory') === 'true' ? { ...preview, inventory } : preview;
  };
  const acceptPost = async (request: IncomingMessage, response: ServerResponse) => {
    posts++;
    expect(request.headers['malm-analysis-view']).toBeUndefined();
    let body = '';
    for await (const chunk of request) {
      body += String(chunk);
    }
    const selected = analysisRequestSchema.parse(parseJson(body));
    if (submitted) {
      expect(selected).toStrictEqual(submitted);
    } else {
      submitted = selected;
    }
    analysisId ??= randomUUID();
    if (loseResponse) {
      loseResponse = false;
      request.socket.destroy();
      return;
    }
    response.statusCode = 202;
    response.end(JSON.stringify(status()));
  };
  const sendReport = (response: ServerResponse) => {
    response.setHeader('Content-Type', 'application/octet-stream');
    response.setHeader('Content-Length', file.bytes);
    response.setHeader('X-Content-SHA256', file.sha256);
    response.end(corrupt ? report.replace('Saved', 'Wrong') : report);
  };
  const sendStatus = (request: IncomingMessage, response: ServerResponse) => {
    const view = request.headers['malm-analysis-view'] === '1';
    sawViewHeader ||= view;
    // An older API ignores the opt-in header and returns the plain status.
    response.end(
      JSON.stringify(view && !olderApi ? { ...status(), view_url: viewUrl() } : status()),
    );
  };
  const respond = async (request: IncomingMessage, response: ServerResponse) => {
    expect(request.headers.authorization).toBe('Bearer fixture-only-api-key');
    response.setHeader('Content-Type', 'application/json');
    const url = request.url ?? '';
    if (url === '/v1/me') {
      response.end(
        JSON.stringify({
          actor: { kind: 'api-key', id: 'fixture' },
          organization: { id: fixture.org, name: 'Fixture', status: 'active' },
        }),
      );
    } else if (url.includes('/preview?')) {
      previews.push(url);
      response.end(JSON.stringify(previewBody(url)));
    } else if (request.method === 'POST') {
      await acceptPost(request, response);
    } else if (url.endsWith('/checkpoint')) {
      response.end(JSON.stringify(manifest()));
    } else if (url.endsWith('/artifacts/0')) {
      sendReport(response);
    } else {
      sendStatus(request, response);
    }
  };
  const server = createServer((request, response) => {
    respond(request, response).catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : new Error('Finite API fixture failed.'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  expect.assert(address && typeof address !== 'string');
  const invoke = (args: string[]) =>
    new Promise<{ code: number; stdout: string }>((resolve) => {
      execFile(
        process.execPath,
        [
          'apps/cli/dist/index.js',
          '--json',
          '--allow-loopback-http',
          '--api-origin',
          `http://127.0.0.1:${String(address.port)}`,
          ...args,
          '--evaluation',
          fixture.evaluation,
          '--execution',
          fixture.execution,
        ],
        {
          env: {
            ...process.env,
            MALM_HOME: join(root, 'home'),
            MALM_API_KEY: 'fixture-only-api-key',
          },
          timeout: 20000,
          maxBuffer: 1024 ** 2,
        },
        (error, stdout) => {
          resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout });
        },
      );
    });
  try {
    const first = await invoke(['analysis', 'start', '--dry-run']);
    expect(first.code).toBe(0);
    expect(posts).toBe(0);
    expect(parseJson(first.stdout)).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      data: { dry_run: true, ...preview },
      next: 'Submit with --yes when ready. Capacity and live model access are not reserved by preview.',
    });
    const ready = await invoke(['analysis', 'start', '--dry-run', '--source', 'ready']);
    expect({
      code: ready.code,
      posts,
      output: parseJson(ready.stdout),
      source: previews.at(-1)?.includes('source=ready'),
      defaultSentSource: previews[0]?.includes('source='),
    }).toStrictEqual({
      code: 0,
      posts: 0,
      output: {
        schema_version: '2.0.0',
        ok: true,
        data: { dry_run: true, ...readyPreview },
        next: 'Submit with --yes when ready. Capacity and live model access are not reserved by preview.',
      },
      source: true,
      defaultSentSource: false,
    });
    expect(
      (await invoke(['analysis', 'start', '--dry-run', '--source', 'ready', '--inventory'])).code,
    ).toBe(1);
    expect(posts).toBe(0);
    const withInventory = await invoke(['analysis', 'start', '--dry-run', '--inventory']);
    expect({
      code: withInventory.code,
      posts,
      inventory: withInventory.stdout.includes(inventory.sha256),
    }).toStrictEqual({
      code: 0,
      posts: 0,
      inventory: true,
    });
    const receiptPath = join(root, 'request.json');
    const uncertain = await invoke(['analysis', 'start', '--yes', '--receipt', receiptPath]);
    expect({
      code: uncertain.code,
      receiptMode: (await stat(receiptPath)).mode & 0o777,
      posts,
    }).toStrictEqual({ code: 1, receiptMode: 0o600, posts: 1 });
    expect(uncertain.stdout).toContain('ANALYSIS_UNCERTAIN');
    const receipt = await readFile(receiptPath, 'utf8');
    expect(receipt).not.toContain('fixture-only-api-key');
    const resumed = await invoke(['analysis', 'start', '--resume', receiptPath]);
    expect(resumed.code).toBe(0);
    expect(posts).toBe(2);
    expect.assert(submitted);
    expect.assert(analysisId);
    completed = true;
    const output = join(root, 'download');
    const downloaded = await invoke([
      'analysis',
      'show',
      '--analysis',
      analysisId,
      '--output',
      output,
    ]);
    expect(downloaded.code).toBe(0);
    expect(parseJson(downloaded.stdout)).toMatchObject({
      schema_version: '2.0.0',
      ok: true,
      data: { analysis: { view_url: viewUrl() } },
    });
    expect({
      report: await readFile(join(output, 'report.html'), 'utf8'),
      receipt: parseJson(await readFile(join(output, 'download-receipt.json'), 'utf8')),
      posts,
      sawViewHeader,
    }).toStrictEqual({
      report,
      receipt: {
        completed: true,
        analysis: { ...status(), view_url: viewUrl() },
        checkpoint_sha256: canonicalJson(toJsonValue(manifest())).hash,
      },
      posts: 2,
      sawViewHeader: true,
    });
    olderApi = true;
    const older = await invoke(['analysis', 'show', '--analysis', analysisId]);
    expect({ code: older.code, analysis: parseJson(older.stdout) }).toMatchObject({
      code: 0,
      analysis: { ok: true, data: { analysis: status() } },
    });
    olderApi = false;
    corrupt = true;
    const partial = join(root, 'partial');
    expect(
      (await invoke(['analysis', 'show', '--analysis', analysisId, '--output', partial])).code,
    ).toBe(1);
    await expect(stat(join(partial, 'download-receipt.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(posts).toBe(2);
    submitted = undefined;
    loseResponse = true;
    const readyReceipt = join(root, 'ready-request.json');
    const readyUncertain = await invoke([
      'analysis',
      'start',
      '--yes',
      '--source',
      'ready',
      '--receipt',
      readyReceipt,
    ]);
    expect({
      code: readyUncertain.code,
      posts,
      source: previews.at(-1)?.includes('source=ready'),
    }).toStrictEqual({ code: 1, posts: 3, source: true });
    expect(readyUncertain.stdout).toContain('ANALYSIS_UNCERTAIN');
    const readyReceiptBody = analysisReceiptSchema.parse(
      parseJson(await readFile(readyReceipt, 'utf8')),
    );
    expect(readyReceiptBody.request).toMatchObject({ baseline_sha256: readySelection.sha256 });
    expect(readyReceiptBody.source).toBe('ready');
    const readyResumed = await invoke(['analysis', 'start', '--resume', readyReceipt]);
    expect({ code: readyResumed.code, posts }).toStrictEqual({ code: 0, posts: 4 });
    expect(parseJson(readyResumed.stdout)).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      data: {
        dry_run: false,
        analysis: status(),
        receipt_path: readyReceipt,
        source: 'ready',
        baseline_sha256: readySelection.sha256,
      },
      next: `malm analysis show --evaluation ${fixture.evaluation} --execution ${fixture.execution} --analysis ${analysisId}`,
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    await rm(root, { recursive: true });
  }
}, 65000);
