import { expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  gradeSchema,
  automaticJudgmentStateSchema,
  controllerExecutionCheckpointSchema,
  controllerResultPageResponseSchema,
  executionSchema,
  reviewAttemptSchema,
  judgeEvidenceManifestSchema,
  controllerActionClaimSchema,
} from '@malm/eval-contracts';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import {
  cliSubmissionResultSchema,
  controllerSavedDownloadReceiptSchema,
} from './downloads.schema.ts';
import type { verifyControllerSavedActions } from './saved-actions.ts';
import { interruptReviewer } from './reviewer-fault.ts';

export const verifyControllerSavedReview = async (
  input: Parameters<typeof verifyControllerSavedActions>[0],
) => {
  const admin = openDatabase(input.database);
  const snapshot = () =>
    admin.execute(
      sql`SELECT md5(string_agg(to_jsonb(t)::text,'' ORDER BY t.trial_id,t.attempt)) AS native_attempts FROM malm.attempts t WHERE org_id=${input.manifest.org_id} AND execution_id=${input.manifest.execution_id}`,
    );
  try {
    expect(
      (
        await admin.execute(
          sql`SELECT count(*)::int AS count FROM malm.trial_actions WHERE org_id=${input.manifest.org_id} AND execution_id=${input.manifest.execution_id}`,
        )
      ).rows,
    ).toStrictEqual([{ count: input.savedRowsBefore ?? 0 }]);
    const before = (await snapshot()).rows;
    if (!input.resumeReceipt) {
      await input.cli(['execution', 'review', ...input.ids, '--dry-run']);
    }
    const accepted = cliSubmissionResultSchema.parse(
      await input.cli([
        'execution',
        'review',
        ...input.ids,
        ...(input.resumeReceipt ? ['--resume', input.resumeReceipt] : []),
      ]),
    );
    const work = accepted.execution.work_request;
    expect(work.action).toBe('judge');
    const replay = cliSubmissionResultSchema.parse(
      await input.cli(['execution', 'review', ...input.ids, '--resume', accepted.receipt_path]),
    );
    expect({ ...replay.execution.work_request, state: work.state }).toStrictEqual(work);
    const recovery =
      input.faultMode === 'reviewer-recovery'
        ? await interruptReviewer(
            input,
            admin,
            controllerActionClaimSchema.strip().parse({
              ...input.manifest,
              request_id: work.request_id,
              action_revision: work.action_revision,
            }),
          )
        : null;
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
      recovery ? 3 : 0,
    );
    expect.assert(watched && typeof watched === 'object' && !Array.isArray(watched));
    expect(executionSchema.parse(watched['execution']).status).toBe(
      recovery ? 'cancelled' : 'completed',
    );
    const response = await input.get(input.root + '/checkpoint');
    expect(response.status).toBe(200);
    const parent = controllerExecutionCheckpointSchema.parse(await response.json());
    expect({ revision: parent.action_revision, grading: parent.grading }).toStrictEqual({
      revision: work.action_revision,
      grading: recovery
        ? { total: 1, passed: 0, failed: 0, incomplete: 1 }
        : { total: 1, passed: 1, failed: 0, incomplete: 0 },
    });
    const pages = await input.get(input.root + '/result-pages');
    const page = controllerResultPageResponseSchema.parse(await pages.json()).page;
    expect.assert(page?.entries[0]?.grading_revision);
    const output = join(input.output, 'judged-download');
    await input.cli(['execution', 'download', ...input.ids, '--output', output]);
    const directory = join(output, 'grading-revisions', '0');
    const saved = controllerSavedDownloadReceiptSchema.parse(
      JSON.parse(await readFile(join(directory, '.malm-download.json'), 'utf8')),
    );
    expect(saved.head).toStrictEqual(page.entries[0].grading_revision);
    expect(canonicalJson(toJsonValue(saved.manifest)).hash).toBe(saved.head.checkpoint.sha256);
    for (const file of saved.manifest.files) {
      const bytes = await readFile(join(directory, file.path));
      expect({
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      }).toStrictEqual({ bytes: file.bytes, sha256: file.sha256 });
    }
    expect.assert(saved.manifest.attempt.grade && saved.manifest.attempt.judge_state);
    const grade = gradeSchema.parse(
      JSON.parse(await readFile(join(directory, saved.manifest.attempt.grade), 'utf8')),
    );
    expect.assert(grade.checks.findings.every((finding) => finding.verdict === 'pass'));
    const state = automaticJudgmentStateSchema.parse(
      JSON.parse(await readFile(join(directory, saved.manifest.attempt.judge_state.path), 'utf8')),
    );
    expect(state.status).toBe(recovery ? 'cancelled' : 'completed');
    expect.assert(state.snapshot);
    const frozen = judgeEvidenceManifestSchema.parse(
      JSON.parse(await readFile(join(directory, state.snapshot.path, 'manifest.json'), 'utf8')),
    );
    const artifact = frozen.sources.find(
      (source) =>
        source.role === 'artifact' &&
        source.original.path.endsWith('/workspace/outputs/result.json'),
    );
    expect.assert(artifact?.status === 'available');
    expect(
      JSON.parse(await readFile(join(directory, state.snapshot.path, artifact.path), 'utf8')),
    ).toStrictEqual({ value: 42 });
    expect(state.reviews.length).toBe(recovery ? 2 : 1);
    const review = state.reviews[0];
    expect.assert(review?.path);
    const attempt = reviewAttemptSchema.parse(
      JSON.parse(await readFile(join(directory, review.path), 'utf8')),
    );
    expect.assert(attempt.status === 'completed');
    expect(attempt.judgment).toStrictEqual({
      expectation_id: 'value-review',
      grade: 'passed',
      explanation: 'Inspected the frozen evidence containing value 42.',
      evidence: [{ source_id: 'task.json', pointer: null, line: 1 }],
      limitations: [],
    });
    const log = await readFile(join(directory, dirname(review.path), attempt.logs), 'utf8');
    expect(log).toContain('MALM_REVIEW_READ_42');
    const rows = (
      await admin.execute(
        sql`SELECT state,jsonb_typeof(reviewer->'stop_proof')='object' AS stopped,jsonb_typeof(reviewer->'release_proof')='object' AS released FROM malm.trial_actions WHERE org_id=${parent.org_id} AND execution_id=${parent.execution_id} AND request_id=${work.request_id}`,
      )
    ).rows;
    expect(rows).toStrictEqual([{ state: 'verified', stopped: true, released: true }]);
    if (recovery) {
      expect(
        (
          await admin.execute(
            sql`SELECT model_budget->'in_flight'->>'state' AS model_state FROM malm.trial_actions WHERE org_id=${parent.org_id} AND execution_id=${parent.execution_id} AND request_id=${work.request_id}`,
          )
        ).rows,
      ).toStrictEqual([{ model_state: 'uncertain' }]);
    }
    expect((await snapshot()).rows).toStrictEqual(before);
    return [
      {
        action: 'judge',
        request_id: work.request_id,
        action_revision: work.action_revision,
        checkpoint_sha256: canonicalJson(toJsonValue(parent)).hash,
        receipt_path: accepted.receipt_path,
        download: output,
        saved_rows: 1,
        verified_saved_rows: 1,
        ...(recovery ? { recovery: await recovery() } : {}),
      },
    ];
  } finally {
    await admin.$client.end();
  }
};
