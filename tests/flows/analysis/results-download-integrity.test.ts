import { once } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionCheckpointSchema,
  controllerResultPageSchema,
  executionSchema,
  sealTrialSelection,
  trialSelectionBatch,
  trialSelectionSchema,
} from '@malm/eval-contracts';
import { expect, test } from 'vitest';
import { analysisFixture } from './analysis.fixture.ts';
import { runCli } from '../../support/disposable-postgres.fixture.ts';

test('CLI download rejects changed result bytes and leaves the bundle incomplete', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'malm-download-integrity-'));
  try {
    const fixture = await analysisFixture(root);
    const { config, manifest } = fixture.source;
    const trial = fixture.input.trials[0]?.entry;
    const file = manifest.files[0];
    expect.assert(trial && file && manifest.result_pages);
    const selection = sealTrialSelection(config, [trial.trial_id]);
    const page = canonicalJson(
      toJsonValue({
        ...controllerResultPageSchema.parse(parseJson(fixture.page.bytes.toString())),
        selection_sha256: selection.sha256,
      }),
    );
    const checkpoint = controllerExecutionCheckpointSchema.parse({
      ...manifest,
      selection_sha256: selection.sha256,
      result_pages: { ...manifest.result_pages, sha256: page.hash, bytes: page.bytes.length },
    });
    const timestamp = '2026-11-04T08:01:00.000Z';
    const execution = executionSchema.parse({
      org_id: fixture.org,
      evaluation_id: fixture.evaluation,
      id: fixture.execution,
      config_snapshot: config,
      input_manifest: {
        key: 'fixture/inputs',
        sha256: manifest.input_sha256,
        bytes: 1,
        revision: 1,
      },
      selection_manifest: selection,
      selected_trials: trialSelectionBatch(fixture.execution, config, selection, 0, 1).map(
        (selected) => trialSelectionSchema.strip().parse(selected),
      ),
      status: 'completed',
      work_request: {
        action: 'execute',
        request_id: manifest.request_id,
        request_hash: 'e'.repeat(64),
        action_revision: manifest.action_revision,
        state: 'finished',
        requested_by: { kind: 'api-key', id: 'fixture' },
        requested_at: timestamp,
      },
      resources: {
        concurrency: 1,
        cpu_millis: 1000,
        memory_mib: 256,
        disk_mib: 256,
        pids: 64,
        timeout_seconds: 60,
        model_calls: 0,
        model_tokens: 0,
      },
      worker_id: null,
      owner_epoch: 0,
      cancel_requested_at: null,
      created_at: timestamp,
      updated_at: timestamp,
    });
    const route = `/v1/orgs/${fixture.org}/executions/${fixture.execution}`;
    const responses = new Map<string, object>([
      [
        '/v1/me',
        {
          actor: { kind: 'api-key', id: 'fixture' },
          organization: {
            id: fixture.org,
            name: 'Fixture',
            status: 'active',
          },
        },
      ],
      [route, execution],
      [`${route}/checkpoint`, checkpoint],
    ]);
    // Keep the original checksum and length so the streamed bytes are what fails validation.
    const changed = manifest.inline_report_html.replace('Original', 'Modified');
    const server = createServer((request, response) => {
      if (request.method === 'GET' && request.url === `${route}/artifacts/0`) {
        response.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': file.bytes,
          'X-Content-SHA256': file.sha256,
        });
        response.end(changed);
        return;
      }
      const body = request.method === 'GET' ? responses.get(request.url ?? '') : undefined;
      response.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body ?? {}));
    });
    try {
      const listening = once(server, 'listening');
      server.listen(0, '127.0.0.1');
      await listening;
      const address = server.address();
      expect.assert(address && typeof address !== 'string');
      const output = join(root, 'download');
      const unrelated = join(root, 'notes.txt');
      await writeFile(unrelated, 'Keep these notes.');
      const result = await runCli(
        `http://127.0.0.1:${String(address.port)}`,
        [
          'execution',
          'download',
          '--evaluation',
          fixture.evaluation,
          '--execution',
          fixture.execution,
          '--output',
          output,
        ],
        {
          cwd: root,
          env: { HOME: root, MALM_HOME: join(root, 'home'), MALM_API_KEY: 'fixture-only-api-key' },
        },
      );
      expect(result.code, result.stdout + result.stderr).toBe(1);
      const response = parseJson(result.stdout);
      expect(response).toMatchObject({
        ok: false,
        error: {
          code: 'ARTIFACT_INVALID',
          message: 'Artifact bytes differ from the frozen manifest.',
        },
      });
      expect(response).not.toHaveProperty('data');
      const receipt = parseJson(await readFile(join(output, '.malm-download.json'), 'utf8'));
      expect(receipt).toMatchObject({
        complete: false,
        checkpoint_sha256: canonicalJson(toJsonValue(checkpoint)).hash,
      });
      expect(receipt).not.toHaveProperty('execution_summary_path');
      expect((await readdir(output)).sort()).toStrictEqual(['.malm-download.json', 'report.html']);
      expect(await readFile(unrelated, 'utf8')).toBe('Keep these notes.');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
