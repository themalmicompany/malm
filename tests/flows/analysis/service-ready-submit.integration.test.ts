import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { toJsonValue, canonicalJson, ApiError } from '@malm/contracts';
import { readAnalysis } from '../../../apps/api/src/evals/analysis/admission.ts';
import { admitAnalysis } from '../../../apps/api/src/evals/analysis/admit.ts';
import { readControllerExecutionResultRow } from '../../../apps/api/src/evals/results/controller-execution.ts';
import {
  finalizedReportExists,
  readySourceError,
} from '../../../apps/api/src/evals/analysis/submit.ts';
import {
  analysisReaderUnsupportedMessage,
  refuseUnsupportedReadyAnalysis,
} from '../../../apps/api/src/evals/analysis/controller.ts';
import { dbUrl } from '../../support/disposable-postgres.fixture.ts';
import { admin, controller, useAnalysisService } from './service.fixture.ts';
import {
  seed,
  insertReadyGrade,
  insertReady,
  insertAttempt,
  readyOf,
  readyPrepared,
  executionRows,
  analysisCount,
  grantCount,
} from './service.seed.fixture.ts';

describe.skipIf(!dbUrl)(
  'analysis with actual PostgreSQL roles and finite model HTTP: ready submit',
  () => {
    useAnalysisService();
    test('a ready submit writes one exact frozen row and leaves the execution untouched', async () => {
      const fixture = await seed({ ready: true });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        checkpoint_sha256: fixture.native.hash,
      });
      const original = await executionRows(fixture);
      const prepared = await readyPrepared(fixture);
      expect(prepared.ready.selection).toStrictEqual({
        source: 'ready',
        selected: 1,
        total: 1,
        sha256: canonicalJson(
          toJsonValue([
            {
              trial_id: entry.trial_id,
              attempt: entry.attempt,
              checkpoint_sha256: fixture.native.hash,
              grading_checkpoint_sha256: null,
            },
          ]),
        ).hash,
        trials: [
          {
            trial_id: entry.trial_id,
            attempt: entry.attempt,
            checkpoint_sha256: fixture.native.hash,
            grading_checkpoint_sha256: null,
          },
        ],
        unavailable: [],
      });
      expect(prepared.source.entries).toStrictEqual([
        {
          trial_id: entry.trial_id,
          scenario_id: entry.scenario_id,
          coding_agent_index: entry.coding_agent_index,
          repetition: entry.repetition,
          attempt: entry.attempt,
          ordinal: entry.ordinal,
          status: 'completed',
          task_may_have_started: true,
          checkpoint: {
            key: `fixture/${fixture.native.hash}`,
            bytes: 128,
            sha256: fixture.native.hash,
          },
        },
      ]);
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, { source: prepared.source, request: prepared.request }),
      );
      expect({
        status: accepted.status,
        source_sha256: accepted.source_sha256,
        source_request_id: accepted.source_request_id,
      }).toStrictEqual({
        status: 'queued',
        source_sha256: prepared.ready.selection.sha256,
        source_request_id: prepared.ready.scope.request_id,
      });
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, accepted.id));
      expect(row.source).toStrictEqual(prepared.source);
      expect(await analysisCount(fixture)).toBe(1);
      expect(await executionRows(fixture)).toStrictEqual(original);
    });
    test('a replayed ready submit returns the same row and creates no model grant', async () => {
      const fixture = await seed({ ready: true });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        checkpoint_sha256: fixture.native.hash,
      });
      const prepared = await readyPrepared(fixture);
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, { source: prepared.source, request: prepared.request }),
      );
      const replayed = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, { source: prepared.source, request: prepared.request }),
      );
      expect(replayed).toStrictEqual(accepted);
      expect({
        rows: await analysisCount(fixture),
        grants: await grantCount(fixture),
      }).toStrictEqual({ rows: 1, grants: 0 });
    });
    test('a changed ready digest on a running execution is stale, not an unavailable checkpoint', async () => {
      const fixture = await seed({ ready: true });
      await admin.execute(
        sql`UPDATE malm.executions SET status='running' WHERE id=${fixture.execution}`,
      );
      const ready = await readyOf(fixture);
      const changed = 'd'.repeat(64);
      expect(changed).not.toBe(ready.selection.sha256);
      const read = (baseline?: string) =>
        fixture.tenant((client) =>
          readControllerExecutionResultRow(
            client,
            fixture.org,
            fixture.evaluation,
            fixture.execution,
            baseline,
          ),
        );
      let unavailable: ApiError | undefined;
      try {
        await read(changed);
      } catch (error) {
        if (!(error instanceof ApiError)) {
          throw error;
        }
        unavailable = error;
      }
      // The stored result head is not a finalized controller results row yet, so the row parse
      // refuses the read with 409 instead of returning null. The finalized probe must treat that
      // refusal as "no report" rather than propagating it.
      expect(unavailable && { status: unavailable.status, code: unavailable.code }).toStrictEqual({
        status: 409,
        code: 'TRIAL_CHECKPOINT_UNAVAILABLE',
      });
      const error = await readySourceError(
        ready.selection.sha256,
        changed,
        () => finalizedReportExists(() => read(undefined)),
        unavailable,
      );
      expect(
        error && { status: error.status, code: error.code, message: error.message },
      ).toStrictEqual({
        status: 409,
        code: 'ANALYSIS_SOURCE_STALE',
        message: 'Evidence changed. Preview again; no analysis was submitted.',
      });
    });
    test('a sibling released between preview and submit makes the ready source stale with no row', async () => {
      const fixture = await seed({ ready: true });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      const sibling = {
        trial_id: 'scenario-0-coding-agent-0-repeat-2',
        scenario_id: 'scenario-0',
        coding_agent_index: 0,
        repetition: 2,
        attempt: 1,
      };
      await admin.execute(
        sql`UPDATE malm.executions SET selection=jsonb_set(selection,'{trials}',${JSON.stringify([entry, sibling])}::jsonb) WHERE id=${fixture.execution}`,
      );
      await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        checkpoint_sha256: fixture.native.hash,
      });
      const prepared = await readyPrepared(fixture);
      expect(prepared.ready.selection.selected).toBe(1);
      await insertAttempt(fixture, {
        trial_id: sibling.trial_id,
        attempt: sibling.attempt,
        scenario_index: 0,
        agent_index: sibling.coding_agent_index,
        repetition: sibling.repetition,
        released: true,
        checkpoint_sha256: 'b'.repeat(64),
      });
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, {
            source: prepared.source,
            request: prepared.request,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SOURCE_STALE' });
      expect(await analysisCount(fixture)).toBe(0);
    });
    test('a changed saved grading reference makes the ready source stale with no row', async () => {
      const fixture = await seed({ ready: true, actionRevision: 2 });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      const sha = await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        checkpoint_sha256: fixture.native.hash,
      });
      await insertReadyGrade(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        source_sha256: sha,
        checkpoint_sha256: 'f'.repeat(64),
      });
      const prepared = await readyPrepared(fixture);
      expect(prepared.ready.selection.trials[0]?.grading_checkpoint_sha256).toBe('f'.repeat(64));
      await insertReadyGrade(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        source_sha256: sha,
        checkpoint_sha256: 'e'.repeat(64),
        action_revision: 2,
      });
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, {
            source: prepared.source,
            request: prepared.request,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SOURCE_STALE' });
      expect(await analysisCount(fixture)).toBe(0);
    });
    test('a wrong tenant cannot admit a ready source and writes no row', async () => {
      const first = await seed({ ready: true });
      const second = await seed();
      const entry = first.input.trials[0]?.entry;
      expect.assert(entry);
      await insertAttempt(first, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        checkpoint_sha256: first.native.hash,
      });
      const prepared = await readyPrepared(first);
      await expect(
        second.tenant((client) =>
          admitAnalysis(client, first.org, { source: prepared.source, request: prepared.request }),
        ),
      ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
      expect(await analysisCount(first)).toBe(0);
      expect(await analysisCount(second)).toBe(0);
    });
    test('parent cancellation rejects a ready submit before any row exists', async () => {
      const fixture = await seed({ ready: true });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        checkpoint_sha256: fixture.native.hash,
      });
      const prepared = await readyPrepared(fixture);
      await admin.execute(
        sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp() WHERE id=${fixture.execution}`,
      );
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, {
            source: prepared.source,
            request: prepared.request,
          }),
        ),
      ).rejects.toMatchObject({
        status: 409,
        code: 'ANALYSIS_READY_SOURCE_CANCELLED',
      });
      expect(await analysisCount(fixture)).toBe(0);
    });
    test('a queued ready row settles once when the runtime lacks the ready reader', async () => {
      const fixture = await seed();
      const stored = await insertReady(fixture);
      expect(await refuseUnsupportedReadyAnalysis(controller, stored)).toBe(true);
      expect(await refuseUnsupportedReadyAnalysis(controller, stored)).toBe(false);
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, stored.id));
      expect({
        status: row.status,
        controller_id: row.controller_id,
        released: row.released_at !== null,
        message: row.message,
        grants: await grantCount(fixture),
      }).toStrictEqual({
        status: 'error',
        controller_id: null,
        released: true,
        message: analysisReaderUnsupportedMessage,
        grants: 0,
      });
    });
    test('an earlier-request released attempt is not selected as ready evidence', async () => {
      const fixture = await seed({ ready: true });
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      await insertAttempt(fixture, {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_index: 0,
        agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
        released: true,
        request_id: randomUUID(),
        checkpoint_sha256: fixture.native.hash,
      });
      const earlier = await readyOf(fixture);
      expect({
        selected: earlier.selection.selected,
        unavailable: earlier.selection.unavailable,
      }).toStrictEqual({
        selected: 0,
        unavailable: [{ trial_id: entry.trial_id, reason: 'no_attempt' }],
      });
    });
  },
);
