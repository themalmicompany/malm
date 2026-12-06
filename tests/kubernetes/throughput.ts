import { expect } from 'vitest';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { JsonValue } from '@malm/contracts';
import {
  controllerExecutionCheckpointSchema,
  controllerResultPageSchema,
  executionSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import { evalLockSchema } from '../../apps/cli/src/api-client/evals/setup/setup.schema.ts';
import {
  cliSubmissionResultSchema,
  controllerDownloadReceiptSchema,
  throughputCountsSchema,
} from './downloads.schema.ts';

export const verifyControllerThroughput = async (input: {
  database: string;
  manifest: z.infer<typeof controllerExecutionCheckpointSchema>;
  output: string;
  root: string;
  source: string;
  cli: (args: string[], expectedExit?: number) => Promise<JsonValue>;
  get: (path: string) => Promise<Response>;
  inspectNative: (directory: string, hash: string) => Promise<void>;
}) => {
  expect(dirname(resolve(input.source))).toBe(resolve('.local/kubernetes'));
  expect(basename(input.source)).toMatch(/^throughput-source-[a-f0-9-]{36}$/u);
  const source = await readFile(input.source);
  expect(source.subarray(0, 4).toString('hex')).toBe('7f454c46');
  const original = executionSchema.parse(await (await input.get(input.root)).json());
  const admin = openDatabase(input.database);
  const lifetime = new AbortController();
  let executionId: string | undefined;
  let observationError: unknown;
  const samples: { at: string; counts: z.infer<typeof throughputCountsSchema> }[] = [];
  const observing = (async () => {
    while (!lifetime.signal.aborted) {
      if (executionId) {
        const result = await admin.execute(
          sql`SELECT count(*)::int AS materialized,count(*) FILTER (WHERE controller_id IS NOT NULL AND released_at IS NULL)::int AS admitted,count(*) FILTER (WHERE status='running')::int AS running,count(*) FILTER (WHERE status='queued')::int AS queued,count(*) FILTER (WHERE checkpoint IS NOT NULL)::int AS captured,count(*) FILTER (WHERE released_at IS NOT NULL)::int AS released,count(*) FILTER (WHERE model_budget->'in_flight'->>'state' IN ('reserved','dispatched'))::int AS model_in_flight,count(*) FILTER (WHERE model_budget->'in_flight'->>'state'='uncertain')::int AS model_uncertain FROM malm.attempts WHERE org_id=${input.manifest.org_id} AND execution_id=${executionId}`,
        );
        expect(result.rows.length).toBe(1);
        samples.push({
          at: new Date().toISOString(),
          counts: throughputCountsSchema.parse(result.rows[0]),
        });
      }
      await delay(2000, undefined, { signal: lifetime.signal }).catch((error: unknown) => {
        if (!lifetime.signal.aborted) {
          throw error;
        }
      });
    }
  })().catch((error: unknown) => {
    observationError = error;
  });
  try {
    expect(
      (
        await admin.execute(
          sql`SELECT id FROM malm.organizations WHERE id=${input.manifest.org_id}::uuid`,
        )
      ).rows,
    ).toStrictEqual([{ id: input.manifest.org_id }]);
    await mkdir(join(input.output, 'fixture'), { recursive: true, mode: 0o700 });
    await writeFile(join(input.output, 'fixture/portable-cli'), source, {
      flag: 'wx',
      mode: 0o700,
    });
    const config = {
      ...original.config_snapshot,
      source: { kind: 'local', path: 'fixture/portable-cli' },
      settings: { repetitions: 100, concurrency: 50 },
      scenarios: original.config_snapshot.scenarios.map((scenario) => ({
        ...scenario,
        expectations: [],
      })),
      evaluation_id: undefined,
    };
    const configPath = join(input.output, 'throughput.json');
    await writeFile(configPath, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
    const started = Date.now();
    await input.cli(['eval', 'setup', 'throughput-fixture', '--config', configPath]);
    const setupLock = evalLockSchema.parse(
      JSON.parse(await readFile(join(input.output, '.malm', 'eval.lock.json'), 'utf8')),
    );
    const setup = setupLock.entries.find(
      (entry) => entry.organization_id === input.manifest.org_id,
    );
    expect.assert(setup);
    expect(setup.organization_id).toBe(input.manifest.org_id);
    const accepted = cliSubmissionResultSchema.parse(
      await input.cli(['eval', 'execute', '--evaluation', setup.evaluation_id]),
    );
    executionId = accepted.execution.id;
    expect(accepted.execution.resources.concurrency).toBe(50);
    const ids = ['--evaluation', setup.evaluation_id, '--execution', executionId];
    const watched = await input.cli([
      'execution',
      'watch',
      ...ids,
      '--request',
      accepted.execution.work_request.request_id,
      '--timeout',
      '3600',
      '--interval',
      '1',
    ]);
    expect.assert(watched && typeof watched === 'object' && !Array.isArray(watched));
    expect(executionSchema.parse(watched['execution']).status).toBe('completed');
    const completed = Date.now();
    const root = `/v1/orgs/${input.manifest.org_id}/executions/${executionId}`;
    const response = await input.get(root + '/checkpoint');
    expect(response.status).toBe(200);
    const checkpoint = controllerExecutionCheckpointSchema.parse(await response.json());
    expect(checkpoint.grading).toStrictEqual({ total: 100, passed: 100, failed: 0, incomplete: 0 });
    const output = join(input.output, 'throughput-download');
    await input.cli(['execution', 'download', ...ids, '--output', output]);
    const saved = controllerDownloadReceiptSchema.parse(
      JSON.parse(await readFile(join(output, '.malm-download.json'), 'utf8')),
    );
    expect(saved.manifest).toStrictEqual(checkpoint);
    let inspected = 0;
    for (const file of await readdir(join(output, 'result-pages'))) {
      const page = controllerResultPageSchema.parse(
        JSON.parse(await readFile(join(output, 'result-pages', file), 'utf8')),
      );
      for (const entry of page.entries) {
        expect(entry.task_may_have_started).toBe(true);
        expect.assert(entry.checkpoint);
        await input.inspectNative(
          join(output, 'trial-results', String(entry.ordinal)),
          entry.checkpoint.sha256,
        );
        inspected++;
      }
    }
    expect(inspected).toBe(100);
    const ownership = (
      await admin.execute(
        sql`SELECT count(*)::int AS attempts,count(DISTINCT trial_id)::int AS distinct_trials,count(DISTINCT pod_identity->>'uid')::int AS distinct_pods,count(*) FILTER (WHERE attempt<>1)::int AS retries,count(*) FILTER (WHERE status='completed' AND checkpoint IS NOT NULL AND released_at IS NOT NULL)::int AS completed_released,count(*) FILTER (WHERE model_budget->'in_flight'->>'state'='uncertain')::int AS uncertain FROM malm.attempts WHERE org_id=${input.manifest.org_id} AND execution_id=${executionId}`,
      )
    ).rows;
    expect(ownership).toStrictEqual([
      {
        attempts: 100,
        distinct_trials: 100,
        distinct_pods: 100,
        retries: 0,
        completed_released: 100,
        uncertain: 0,
      },
    ]);
    expect(samples.length).toBeGreaterThan(0);
    const peakAdmitted = Math.max(...samples.map((sample) => sample.counts.admitted));
    const peakRunning = Math.max(...samples.map((sample) => sample.counts.running));
    expect(peakAdmitted).toBe(2);
    expect(peakRunning).toBe(2);
    return {
      requested_trials: 100,
      requested_concurrency: 50,
      controller_active_trial_cap: 2,
      measured_peak_admitted: peakAdmitted,
      measured_peak_running: peakRunning,
      deterministic_checks_only: true,
      execution_id: executionId,
      request_id: accepted.execution.work_request.request_id,
      receipt_path: accepted.receipt_path,
      checkpoint_sha256: canonicalJson(toJsonValue(checkpoint)).hash,
      setup_to_completion_ms: completed - started,
      download_ms: Date.now() - completed,
      inspected_native_results: inspected,
      ownership,
      samples,
      output,
      paid_model_calls: false,
      limitation:
        'Finite local provider; hardware, target APIs and real model rate limits need separate cloud acceptance.',
    };
  } finally {
    lifetime.abort();
    await observing;
    await writeFile(join(input.output, 'throughput-samples.json'), JSON.stringify(samples), {
      mode: 0o600,
      flag: 'wx',
    });
    await admin.$client.end();
    expect(observationError).toBeUndefined();
  }
};
