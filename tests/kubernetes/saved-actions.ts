import { expect } from 'vitest';
import { createHash } from 'node:crypto';
import { v4 as randomUUID } from 'uuid';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import type { JsonValue } from '@malm/contracts';
import { canonicalJson, toJsonValue, apiErrorResponseSchema } from '@malm/contracts';
import { sql } from 'drizzle-orm';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import {
  controllerExecutionCheckpointSchema,
  controllerResultPageResponseSchema,
  controllerResultPageSchema,
  controllerSavedTrialHeadSchema,
  controllerSavedTrialCheckpointSchema,
  gradeSchema,
  executionSchema,
  controllerActionClaimSchema,
} from '@malm/eval-contracts';
import {
  cliSubmissionResultSchema,
  controllerNativeDownloadReceiptSchema,
  controllerSavedDownloadReceiptSchema,
} from './downloads.schema.ts';
import { savedActionReceiptSchema } from '../../apps/cli/src/api-client/evals/saved/saved.schema.ts';
import { interruptSavedCommit, controlSavedCoordinator } from './saved-fault.ts';

export const verifyControllerSavedActions = async (input: {
  database: string;
  output: string;
  manifest: z.infer<typeof controllerExecutionCheckpointSchema>;
  root: string;
  ids: string[];
  resumeReceipt?: string | undefined;
  previous?: z.infer<typeof controllerExecutionCheckpointSchema> | undefined;
  faultControl?: string | undefined;
  faultMode?: 'commit-crash' | 'queued-cancel' | 'reviewer-recovery' | undefined;
  savedRowsBefore?: number | undefined;
  cli: (args: string[], expectedExit?: number) => Promise<JsonValue>;
  get: (path: string) => Promise<Response>;
  post: (path: string, body: JsonValue) => Promise<Response>;
}) => {
  if (input.manifest.result_entries === 0) {
    return verifyUnmaterializedRender(input);
  }
  const admin = openDatabase(input.database);
  const snapshot = () =>
    admin.execute(sql`SELECT s.prepared_image,s.preparation,
    (SELECT md5(string_agg(to_jsonb(t)::text,'' ORDER BY t.trial_id,t.attempt)) FROM malm.attempts t WHERE t.org_id=e.org_id AND t.execution_id=e.id) AS native_attempts
    FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${input.manifest.org_id} AND e.id=${input.manifest.execution_id}`);
  const firstPage = controllerResultPageSchema.parse(
    JSON.parse(await readFile(join(input.output, 'parent-download/result-pages/0.json'), 'utf8')),
  );
  const firstTrial = firstPage.entries[0];
  expect.assert(firstTrial);
  const originals = new Map<string, { hash: string; grade: z.infer<typeof gradeSchema> }>();
  for (const entry of firstPage.entries) {
    expect.assert(entry.checkpoint);
    const directory = join(input.output, 'parent-download/trial-results', String(entry.ordinal));
    const native = controllerNativeDownloadReceiptSchema.parse(
      JSON.parse(await readFile(join(directory, '.malm-download.json'), 'utf8')),
    );
    expect.assert(native.manifest.attempts[0]?.grade);
    const grade = gradeSchema.parse(
      JSON.parse(await readFile(join(directory, native.manifest.attempts[0].grade), 'utf8')),
    );
    originals.set(entry.trial_id, { hash: entry.checkpoint.sha256, grade });
  }
  let current = input.resumeReceipt ? input.previous : input.manifest;
  expect.assert(current);
  const parents = [current];
  const historicalHeads = firstPage.entries.flatMap((entry) =>
    entry.grading_revision ? [entry.grading_revision] : [],
  );
  const evidence = [];
  try {
    expect(
      (
        await admin.execute(
          sql`SELECT count(*)::int AS count FROM malm.trial_actions WHERE org_id=${current.org_id} AND execution_id=${current.execution_id}`,
        )
      ).rows,
    ).toStrictEqual([
      { count: input.savedRowsBefore ?? (input.resumeReceipt ? firstPage.entries.length : 0) },
    ]);
    const before = (await snapshot()).rows;
    const actions = input.faultControl
      ? (['grade'] as const)
      : (['grade', 'render', 'grade'] as const);
    for (const [index, action] of actions.entries()) {
      // The work request and HTTP route keep the server's render name; the CLI names it render.
      const command = action === 'render' ? 'render' : 'grade';
      const cliCommand = action === 'render' ? 'render' : 'grade';
      const selected =
        index === 2 || input.faultControl
          ? [firstTrial.trial_id]
          : firstPage.entries.map((e) => e.trial_id);
      const options = index === 2 || input.faultControl ? ['--trial', firstTrial.trial_id] : [];
      const baseline = canonicalJson(toJsonValue(current)).hash;
      if (!(index === 0 && input.resumeReceipt)) {
        await input.cli(['execution', cliCommand, ...input.ids, ...options, '--dry-run']);
      }
      const queuedCancellation = input.faultMode === 'queued-cancel';
      const priorScope = controllerActionClaimSchema.strip().parse(current);
      const control = input.faultControl;
      if (queuedCancellation) {
        expect.assert(control);
      }
      const paused =
        queuedCancellation && control
          ? await controlSavedCoordinator(control, 'pause', priorScope)
          : null;
      let accepted: z.infer<typeof cliSubmissionResultSchema>;
      let resumed: JsonValue = null;
      try {
        accepted = cliSubmissionResultSchema.parse(
          await input.cli([
            'execution',
            cliCommand,
            ...input.ids,
            ...options,
            ...(index === 0 && input.resumeReceipt ? ['--resume', input.resumeReceipt] : []),
          ]),
        );
        if (queuedCancellation) {
          expect(
            (
              await admin.execute(
                sql`SELECT state,request_sha256,checkpoint,outcome FROM malm.trial_actions WHERE org_id=${current.org_id} AND execution_id=${current.execution_id} AND request_id=${accepted.execution.work_request.request_id}`,
              )
            ).rows,
          ).toStrictEqual([
            { state: 'queued', request_sha256: null, checkpoint: null, outcome: null },
          ]);
          const cancellation = await input.cli(['execution', 'cancel', ...input.ids]);
          expect.assert(
            cancellation && typeof cancellation === 'object' && !Array.isArray(cancellation),
          );
          expect(cancellation['cancellation_recorded']).toBe(true);
        }
      } finally {
        if (paused && control) {
          resumed = await controlSavedCoordinator(control, 'resume', priorScope);
        }
      }
      const work = accepted.execution.work_request;
      expect.assert(work.action === action);
      const recovered =
        input.faultMode === 'commit-crash' && input.faultControl
          ? await interruptSavedCommit(
              admin,
              input.faultControl,
              {
                org_id: current.org_id,
                evaluation_id: current.evaluation_id,
                execution_id: current.execution_id,
                request_id: work.request_id,
                action_revision: work.action_revision,
                controller_id: current.controller_id,
              },
              firstTrial.trial_id,
            )
          : null;
      expect(accepted.execution.resources).toStrictEqual({
        concurrency: 1,
        cpu_millis: 500,
        memory_mib: 768,
        disk_mib: action === 'grade' ? 256 * selected.length : 128,
        pids: 192,
        timeout_seconds: 300,
        model_calls: 0,
        model_tokens: 0,
      });
      const receipt = savedActionReceiptSchema.parse(
        JSON.parse(await readFile(accepted.receipt_path, 'utf8')),
      );
      expect({
        request: work.request_id,
        revision: work.action_revision,
        baseline: work.baseline.manifest_sha256,
      }).toStrictEqual({
        request: receipt.request.request_id,
        revision: current.action_revision + 1,
        baseline,
      });
      expect(receipt.request.trials).toStrictEqual(
        action === 'render'
          ? []
          : firstPage.entries
              .filter((e) => selected.includes(e.trial_id))
              .map((e) => ({ trial_id: e.trial_id, attempt: e.attempt }))
              .sort((a, b) => a.trial_id.localeCompare(b.trial_id)),
      );
      const replays = await Promise.all([
        input.cli(['execution', cliCommand, ...input.ids, '--resume', accepted.receipt_path]),
        input.cli(['execution', cliCommand, ...input.ids, '--resume', accepted.receipt_path]),
      ]);
      for (const replay of replays) {
        expect({
          ...cliSubmissionResultSchema.parse(replay).execution.work_request,
          state: work.state,
        }).toStrictEqual(work);
      }
      const stale = await input.post(
        `${input.root}/${command}`,
        toJsonValue({ ...receipt.request, request_id: randomUUID() }),
      );
      expect(stale.status).toBe(409);
      expect(apiErrorResponseSchema.parse(await stale.json()).error.code).toBe(
        'EXECUTION_BASELINE_STALE',
      );
      const watched = await input.cli(
        [
          'execution',
          'watch',
          ...input.ids,
          '--request',
          work.request_id,
          '--timeout',
          '600',
          '--interval',
          '1',
        ],
        queuedCancellation ? 3 : 0,
      );
      expect.assert(watched && typeof watched === 'object' && !Array.isArray(watched));
      expect(executionSchema.parse(watched['execution']).status).toBe(
        queuedCancellation ? 'cancelled' : 'completed',
      );
      const response = await input.get(input.root + '/checkpoint');
      expect(response.status).toBe(200);
      current = controllerExecutionCheckpointSchema.parse(await response.json());
      expect({
        revision: current.action_revision,
        request: current.request_id,
        status: current.status,
        grading: current.grading,
        progress: current.progress,
      }).toStrictEqual({
        revision: work.action_revision,
        request: work.request_id,
        status: queuedCancellation ? 'cancelled' : 'completed',
        grading: input.manifest.grading,
        progress: input.manifest.progress,
      });
      const pageResponse = await input.get(input.root + '/result-pages');
      expect(pageResponse.status).toBe(200);
      const page = controllerResultPageResponseSchema.parse(await pageResponse.json()).page;
      expect.assert(page);
      expect(
        page.entries.map(({ trial_id, attempt, checkpoint }) => ({
          trial_id,
          attempt,
          checkpoint,
        })),
      ).toStrictEqual(
        firstPage.entries.map(({ trial_id, attempt, checkpoint }) => ({
          trial_id,
          attempt,
          checkpoint,
        })),
      );
      const rows = (
        await admin.execute(
          sql`SELECT state,outcome FROM malm.trial_actions WHERE org_id=${current.org_id} AND execution_id=${current.execution_id} AND request_id=${work.request_id} ORDER BY trial_id`,
        )
      ).rows;
      expect(rows.length).toBe(action === 'grade' ? selected.length : 0);
      for (const row of rows) {
        if (queuedCancellation) {
          expect(row).toStrictEqual({ state: 'cancelled', outcome: null });
          expect(
            (
              await input.get(
                `${input.root}/trials/${firstTrial.trial_id}/attempts/${String(work.grading_revisions[0]?.attempt)}/grades/${work.grading_revisions[0]?.grade_id ?? ''}/checkpoint`,
              )
            ).status,
          ).toBe(404);
          continue;
        }
        expect(row['state']).toBe('verified');
        const head = controllerSavedTrialHeadSchema.parse(row['outcome']);
        expect({
          revision: head.action_revision,
          request: head.request_id,
          source: head.source_sha256,
          verdict: head.verdict,
        }).toStrictEqual({
          revision: work.action_revision,
          request: work.request_id,
          source: originals.get(head.trial_id)?.hash,
          verdict: 'passed',
        });
        expect(
          page.entries.find((e) => e.trial_id === head.trial_id)?.grading_revision,
        ).toStrictEqual(head);
        historicalHeads.push(head);
      }
      const output = join(input.output, `saved-download-${String(index)}`);
      await input.cli(['execution', 'download', ...input.ids, '--output', output]);
      for (const entry of page.entries) {
        const head = entry.grading_revision;
        expect.assert(head);
        const directory = join(output, 'grading-revisions', String(entry.ordinal));
        const saved = controllerSavedDownloadReceiptSchema.parse(
          JSON.parse(await readFile(join(directory, '.malm-download.json'), 'utf8')),
        );
        expect(saved.head).toStrictEqual(head);
        const manifest = saved.manifest;
        expect(canonicalJson(toJsonValue(manifest)).hash).toBe(head.checkpoint.sha256);
        expect(manifest.files.length).toBe(manifest.source.files.length + 1);
        for (const file of manifest.files) {
          const bytes = await readFile(join(directory, file.path));
          expect({
            bytes: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
          }).toStrictEqual({ bytes: file.bytes, sha256: file.sha256 });
        }
        expect.assert(manifest.attempt.grade);
        const grade = gradeSchema.parse(
          JSON.parse(await readFile(join(directory, manifest.attempt.grade), 'utf8')),
        );
        const allocated =
          action === 'grade'
            ? work.grading_revisions.find((r) => r.trial_id === entry.trial_id)
            : undefined;
        if (allocated && !queuedCancellation) {
          expect({ id: grade.grade_id, at: grade.created_at }).toStrictEqual({
            id: allocated.grade_id,
            at: allocated.created_at,
          });
        }
        const original = originals.get(entry.trial_id);
        expect.assert(original);
        expect(grade).toStrictEqual({
          ...original.grade,
          grade_id: grade.grade_id,
          created_at: grade.created_at,
        });
      }
      for (const old of parents) {
        const hash = canonicalJson(toJsonValue(old)).hash;
        const previous = await input.get(input.root + '/checkpoint?baseline=' + hash);
        expect(previous.status).toBe(200);
        expect(controllerExecutionCheckpointSchema.parse(await previous.json())).toStrictEqual(old);
        const artifact = await input.get(input.root + '/artifacts/0?baseline=' + hash);
        expect(artifact.status).toBe(200);
        expect(Buffer.from(await artifact.arrayBuffer()).toString()).toBe(old.inline_report_html);
      }
      for (const head of historicalHeads) {
        const path = `${input.root}/trials/${head.trial_id}/attempts/${String(head.attempt)}/grades/${head.grade_id}/checkpoint`;
        const response = await input.get(path);
        expect(response.status).toBe(200);
        expect(
          canonicalJson(
            toJsonValue(controllerSavedTrialCheckpointSchema.parse(await response.json())),
          ).hash,
        ).toBe(head.checkpoint.sha256);
        expect((await input.get(path.replace(head.request_id, randomUUID()))).status).toBe(404);
        expect((await input.get(path.replace(head.org_id, randomUUID()))).status).toBe(404);
      }
      expect((await snapshot()).rows).toStrictEqual(before);
      const recovery = recovered ? await recovered() : null;
      const cancellation =
        queuedCancellation && control
          ? {
              paused,
              resumed,
              proof: await controlSavedCoordinator(
                control,
                'inspect-cancelled',
                controllerActionClaimSchema.strip().parse(current),
              ),
            }
          : null;
      parents.push(current);
      evidence.push({
        action,
        request_id: work.request_id,
        action_revision: work.action_revision,
        checkpoint_sha256: canonicalJson(toJsonValue(current)).hash,
        receipt_path: accepted.receipt_path,
        download: output,
        verified_saved_rows: rows.filter((row) => row['state'] === 'verified').length,
        saved_rows: rows.length,
        ...(recovery ? { recovery } : {}),
        ...(cancellation ? { cancellation } : {}),
      });
    }
    const first = historicalHeads[0];
    expect.assert(first);
    await expect(
      admin.execute(
        sql`UPDATE malm.trial_actions SET outcome=jsonb_set(outcome,'{verdict}','"failed"'::jsonb) WHERE org_id=${first.org_id} AND execution_id=${first.execution_id} AND request_id=${first.request_id} AND trial_id=${first.trial_id}`,
      ),
    ).rejects.toMatchObject({ cause: { code: '23514' } });
    expect((await snapshot()).rows).toStrictEqual(before);
    return evidence;
  } finally {
    await admin.$client.end();
  }
};

const verifyUnmaterializedRender = async (
  input: Parameters<typeof verifyControllerSavedActions>[0],
) => {
  const admin = openDatabase(input.database);
  const snapshot = () =>
    admin.execute(sql`SELECT s.prepared_image,s.preparation,e.materialized_count::int,e.is_materialized,e.status AS unmaterialized_status,
    (SELECT count(*)::int FROM malm.attempts WHERE execution_id=e.id) AS attempts,
    (SELECT count(*)::int FROM malm.trial_actions WHERE execution_id=e.id) AS saved
    FROM malm.executions e LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${input.manifest.org_id} AND e.id=${input.manifest.execution_id}`);
  try {
    const before = (await snapshot()).rows;
    expect(before).toStrictEqual([
      {
        prepared_image: null,
        preparation: null,
        materialized_count: 0,
        is_materialized: false,
        unmaterialized_status: 'cancelled',
        attempts: 0,
        saved: 0,
      },
    ]);
    expect(input.manifest.progress).toStrictEqual({
      total: 1000,
      queued: 0,
      preparing: 0,
      running: 0,
      finalizing: 0,
      stopping: 0,
      completed: 0,
      failed: 0,
      cancelled: 1000,
      unknown: 0,
      retained: 0,
      requested_concurrency: 1,
      effective_concurrency: 1,
      admitted_pending: 0,
      materialized: 0,
    });
    await input.cli(['execution', 'render', ...input.ids, '--dry-run']);
    const accepted = cliSubmissionResultSchema.parse(
      await input.cli(['execution', 'render', ...input.ids]),
    );
    const work = accepted.execution.work_request;
    expect.assert(work.action === 'render');
    const receipt = savedActionReceiptSchema.parse(
      JSON.parse(await readFile(accepted.receipt_path, 'utf8')),
    );
    expect(receipt.request.trials).toStrictEqual([]);
    expect(work.grading_revisions).toStrictEqual([]);
    expect(work.action_revision).toBe(input.manifest.action_revision + 1);
    const watched = await input.cli(
      [
        'execution',
        'watch',
        ...input.ids,
        '--request',
        work.request_id,
        '--timeout',
        '300',
        '--interval',
        '1',
      ],
      3,
    );
    expect.assert(watched && typeof watched === 'object' && !Array.isArray(watched));
    expect(executionSchema.parse(watched['execution']).status).toBe('cancelled');
    const response = await input.get(input.root + '/checkpoint');
    expect(response.status).toBe(200);
    const manifest = controllerExecutionCheckpointSchema.parse(await response.json());
    expect({
      request: manifest.request_id,
      revision: manifest.action_revision,
      status: manifest.status,
      progress: manifest.progress,
      grading: manifest.grading,
      entries: manifest.result_entries,
      pages: manifest.result_pages,
      preparation: manifest.preparation_sha256,
    }).toStrictEqual({
      request: work.request_id,
      revision: work.action_revision,
      status: 'cancelled',
      progress: input.manifest.progress,
      grading: input.manifest.grading,
      entries: 0,
      pages: null,
      preparation: null,
    });
    const output = join(input.output, 'unmaterialized-render-download');
    await input.cli(['execution', 'download', ...input.ids, '--output', output]);
    expect(await readFile(join(output, 'report.html'), 'utf8')).toBe(manifest.inline_report_html);
    const original = await input.get(
      input.root + '/checkpoint?baseline=' + canonicalJson(toJsonValue(input.manifest)).hash,
    );
    expect(original.status).toBe(200);
    expect(controllerExecutionCheckpointSchema.parse(await original.json())).toStrictEqual(
      input.manifest,
    );
    expect((await snapshot()).rows).toStrictEqual(before);
    return [
      {
        action: 'render',
        request_id: work.request_id,
        action_revision: work.action_revision,
        checkpoint_sha256: canonicalJson(toJsonValue(manifest)).hash,
        receipt_path: accepted.receipt_path,
        download: output,
        verified_saved_rows: 0,
      },
    ];
  } finally {
    await admin.$client.end();
  }
};
