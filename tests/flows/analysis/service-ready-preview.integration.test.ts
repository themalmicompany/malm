import { describe, expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { toJsonValue, canonicalJson } from '@malm/contracts';
import { previewReadyAnalysis } from '../../../apps/api/src/evals/analysis/admission.ts';
import { selectReadyAnalysis } from '../../../apps/api/src/evals/analysis/ready.ts';
import { dbUrl } from '../../support/disposable-postgres.fixture.ts';
import { admin, forwarded, redisUrl, useAnalysisService } from './service.fixture.ts';
import { seed, insertGrade, insertAttempt, readyOf } from './service.seed.fixture.ts';

describe.skipIf(!dbUrl || !redisUrl)(
  'analysis with actual PostgreSQL roles, Redis and finite model HTTP: ready preview',
  () => {
    useAnalysisService();
    test('ready preview selects N of M released sanitized attempts with an exact digest and no side effects', async () => {
      const fixture = await seed({ ready: true });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      const sha = await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        released: true,
      });
      await insertGrade(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        source_sha256: sha,
        checkpoint_sha256: 'f'.repeat(64),
      });
      const trials = [
        {
          trial_id: entry.trial_id,
          attempt: entry.attempt,
          checkpoint_sha256: sha,
          grading_checkpoint_sha256: 'f'.repeat(64),
        },
      ];
      const digest = canonicalJson(toJsonValue(trials)).hash;
      const counts = (
        await admin.execute(
          sql`SELECT count(*)::int AS count FROM malm.analyses WHERE execution_id=${fixture.execution}`,
        )
      ).rows;
      const calls = forwarded;
      const ready = await readyOf(fixture);
      const preview = previewReadyAnalysis(ready.config, 0, ready);
      expect(preview.ready_selection).toStrictEqual({
        source: 'ready',
        selected: 1,
        total: 1,
        sha256: digest,
        trials,
        unavailable: [],
      });
      expect({ baseline: preview.baseline_sha256, trial_count: preview.trial_count }).toStrictEqual(
        {
          baseline: digest,
          trial_count: 1,
        },
      );
      expect(
        (
          await admin.execute(
            sql`SELECT count(*)::int AS count FROM malm.analyses WHERE execution_id=${fixture.execution}`,
          )
        ).rows,
      ).toStrictEqual(counts);
      expect(forwarded).toBe(calls);
    });
    test('ready preview reports running, unreleased and unsanitized slots and rejects cancellation', async () => {
      const fixture = await seed({ ready: true });
      const slot = (index: number) => ({
        trial_id: `scenario-0-coding-agent-0-repeat-${String(index + 1)}`,
        scenario_id: 'scenario-0',
        coding_agent_index: 0,
        repetition: index + 1,
        attempt: 1,
      });
      await admin.execute(
        sql`UPDATE malm.executions
        SET selection=jsonb_set(selection,'{trials}',${JSON.stringify([slot(0), slot(1), slot(2), slot(3)])}::jsonb)
        WHERE org_id=${fixture.org} AND id=${fixture.execution}`,
      );
      const sha = await insertAttempt(fixture, {
        ...slot(0),
        released: true,
      });
      await insertAttempt(fixture, {
        ...slot(1),
        status: 'running',
        capture: 'none',
        retention_state: 'none',
      });
      await insertAttempt(fixture, {
        ...slot(2),
        released: false,
        retention_state: 'captured',
      });
      await insertAttempt(fixture, {
        ...slot(3),
        redaction_checked: false,
        released: false,
      });
      const trials = [
        {
          trial_id: slot(0).trial_id,
          attempt: 1,
          checkpoint_sha256: sha,
          grading_checkpoint_sha256: null,
        },
      ];
      expect((await readyOf(fixture)).selection).toStrictEqual({
        source: 'ready',
        selected: 1,
        total: 4,
        sha256: canonicalJson(toJsonValue(trials)).hash,
        trials,
        unavailable: [
          { trial_id: slot(1).trial_id, reason: 'running' },
          { trial_id: slot(2).trial_id, reason: 'not_released' },
          { trial_id: slot(3).trial_id, reason: 'not_sanitized' },
        ],
      });
      await admin.execute(
        sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp() WHERE id=${fixture.execution}`,
      );
      await expect(readyOf(fixture)).rejects.toMatchObject({
        status: 409,
        code: 'ANALYSIS_READY_SOURCE_CANCELLED',
      });
    });
    test('ready preview is tenant scoped', async () => {
      const first = await seed({ ready: true });
      const second = await seed({ ready: true });
      const firstEntry = first.input.trials[0]?.entry;
      const secondEntry = second.input.trials[0]?.entry;
      expect.assert(firstEntry);
      expect.assert(secondEntry);
      await insertAttempt(second, {
        trial_id: secondEntry.trial_id,
        attempt: secondEntry.attempt,
        released: true,
      });
      await expect(
        first.tenant((client) =>
          selectReadyAnalysis(client, second.org, second.evaluation, second.execution),
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect((await readyOf(second)).selection.selected).toBe(1);
      expect((await readyOf(first)).selection).toStrictEqual({
        source: 'ready',
        selected: 0,
        total: 1,
        sha256: canonicalJson(toJsonValue([])).hash,
        trials: [],
        unavailable: [{ trial_id: firstEntry.trial_id, reason: 'no_attempt' }],
      });
    });
    test('a changed grading reference changes the ready digest', async () => {
      const fixture = await seed({ ready: true, actionRevision: 2 });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      const sha = await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        released: true,
      });
      await insertGrade(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        source_sha256: sha,
        checkpoint_sha256: 'f'.repeat(64),
      });
      const before = await readyOf(fixture);
      const first = previewReadyAnalysis(before.config, 0, before);
      await insertGrade(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        source_sha256: sha,
        checkpoint_sha256: 'e'.repeat(64),
        action_revision: 2,
      });
      const after = await readyOf(fixture);
      const second = previewReadyAnalysis(after.config, 0, after);
      expect(first.ready_selection?.trials[0]?.grading_checkpoint_sha256).toBe('f'.repeat(64));
      expect(second.ready_selection?.trials[0]?.grading_checkpoint_sha256).toBe('e'.repeat(64));
      expect(second.ready_selection?.sha256).not.toBe(first.ready_selection?.sha256);
    });
  },
);
