import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { toJsonValue } from '@malm/contracts';
import {
  analysisReviewer,
  cancelAnalysis,
  publicAnalysis,
  readAnalysis,
  readAnalysisStatus,
} from '../../../apps/api/src/evals/analysis/admission.ts';
import { admitAnalysis } from '../../../apps/api/src/evals/analysis/admit.ts';
import {
  analysisControllerScope,
  analysisRestartInterimMessage,
  analysisOutputRecoveryMessage,
  claimAnalysis,
  freezeAnalysisInput,
  finishAnalysis,
  pendingAnalyses,
} from '../../../apps/api/src/evals/analysis/controller.ts';
import { dbUrl } from '../../support/disposable-postgres.fixture.ts';
import { admin, api, controller, model, useAnalysisService } from './service.fixture.ts';
import { seed, executionRows } from './service.seed.fixture.ts';

describe.skipIf(!dbUrl)(
  'analysis with actual PostgreSQL roles and finite model HTTP: admission and cancellation',
  () => {
    useAnalysisService();
    test('pending analyses give waiting recoveries and queued work a turn', async ({
      onTestFinished,
    }) => {
      const fixture = await seed();
      onTestFinished(async () => {
        await admin.execute(sql`DELETE FROM malm.analyses WHERE org_id=${fixture.org}`);
      });
      const insertAnalysis = async (value: {
        message?: string;
        createdAt: Date;
        updatedAt: Date;
      }) => {
        const id = randomUUID();
        await admin.execute(sql`INSERT INTO malm.analyses(
          id,org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,replaces_existing,
          settings_sha256,status,artifact_sha256,controller_id,message,created_at,updated_at)
          VALUES(${id},${fixture.org},${fixture.execution},${randomUUID()},${'b'.repeat(64)},
            ${toJsonValue(fixture.readySource)}::jsonb,0,${toJsonValue(fixture.readySource.config.agents[0])}::jsonb,false,
            ${fixture.input.settings_sha256},
            ${value.message ? 'recovery_required' : 'queued'},${'f'.repeat(64)},
            ${value.message ? fixture.controller : null},${value.message ?? null},
            ${value.createdAt},${value.updatedAt})`);
        return id;
      };
      // Recently attempted recoveries would fill a creation-ordered page and block new work.
      for (let index = 0; index < 8; index++) {
        await insertAnalysis({
          message: analysisOutputRecoveryMessage,
          createdAt: new Date('1997-01-01T00:00:00Z'),
          updatedAt: new Date('2000-01-01T00:00:00Z'),
        });
      }
      await insertAnalysis({
        message: 'Retain the original reviewer; no model replay is authorized.',
        createdAt: new Date('1996-01-01T00:00:00Z'),
        updatedAt: new Date('1996-01-01T00:00:00Z'),
      });
      const ordinary = await insertAnalysis({
        message: analysisOutputRecoveryMessage,
        createdAt: new Date('1997-03-01T00:00:00Z'),
        updatedAt: new Date('1998-01-01T00:00:00Z'),
      });
      const interim = await insertAnalysis({
        message: analysisRestartInterimMessage,
        createdAt: new Date('1997-02-01T00:00:00Z'),
        updatedAt: new Date('1998-02-01T00:00:00Z'),
      });
      // A full page of arrivals must still leave room for both long-waiting recoveries.
      const queued = [];
      for (let index = 0; index < 8; index++) {
        queued.push(
          await insertAnalysis({
            createdAt: new Date(Date.UTC(1999, 0, 1, 0, 0, index)),
            updatedAt: new Date('2001-01-01T00:00:00Z'),
          }),
        );
      }
      const pending = await pendingAnalyses(controller, fixture.controller);
      expect(pending.map((row) => row.id)).toStrictEqual([
        ordinary,
        interim,
        ...queued.slice(0, 6),
      ]);
    });
    test('the analysis reviewer follows the plan auth stored on the execution', async () => {
      const fixture = await seed();
      const reviewerIndex = fixture.source.config.agents.findIndex(
        (agent) => agent.kind === 'claude',
      );
      const claude = fixture.source.config.agents[reviewerIndex];
      expect.assert(claude);
      const reviewer = () =>
        fixture.tenant((client) =>
          analysisReviewer(
            client,
            { org: fixture.org, execution: fixture.execution },
            { config: fixture.source.config, reviewerIndex, reviewModels: ['gpt-5.2'] },
          ),
        );
      expect(await reviewer()).toStrictEqual({
        kind: 'codex',
        model: 'gpt-5.2',
        auth: { kind: 'api-key', key_env: 'OPENAI_API_KEY' },
      });
      await admin.execute(
        sql`UPDATE malm.executions SET uses_plan_auth=true WHERE id=${fixture.execution}`,
      );
      expect(await reviewer()).toStrictEqual(claude);
    });
    test('status and cancel still work on a row whose controller columns no longer parse', async () => {
      const fixture = await seed();
      const id = randomUUID();
      // An older release wrote a key this release does not know into a controller-only column.
      await admin.execute(sql`INSERT INTO malm.analyses(
        id,org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,replaces_existing,reviewer,
        settings_sha256,status,artifact_sha256)
        VALUES(${id},${fixture.org},${fixture.execution},${randomUUID()},${'b'.repeat(64)},
          ${toJsonValue(fixture.readySource)}::jsonb,0,${toJsonValue(fixture.readySource.config.agents[0])}::jsonb,false,${toJsonValue({ legacy: true })}::jsonb,
          ${fixture.input.settings_sha256},'queued',${'f'.repeat(64)})`);
      await expect(
        fixture.tenant((client) => readAnalysis(client, fixture.org, id)),
      ).rejects.toThrow(/unrecognized_keys|Unrecognized key/u);
      const before = await fixture.tenant(async (client) =>
        publicAnalysis(client, await readAnalysisStatus(client, fixture.org, id)),
      );
      expect(before.id).toBe(id);
      const status = await fixture.tenant(async (client) =>
        cancelAnalysis(client, await readAnalysisStatus(client, fixture.org, id)),
      );
      expect(status.cancel_requested_at).not.toBeNull();
      expect(status).toStrictEqual({
        ...before,
        cancel_requested_at: status.cancel_requested_at,
        updated_at: status.updated_at,
      });
      expect(
        (
          await admin.execute(
            sql`SELECT cancel_requested_at IS NOT NULL AS cancelled FROM malm.analyses WHERE id=${id}`,
          )
        ).rows,
      ).toStrictEqual([{ cancelled: true }]);
    });
    test('idempotency, tenant isolation, stale previews and cancellation leave source rows unchanged', async () => {
      const fixture = await seed();
      const original = await executionRows(fixture);
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, {
          source: fixture.source,
          request: fixture.request,
          selection: fixture.selection,
        }),
      );
      const replayed = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, {
          source: fixture.source,
          request: fixture.request,
          selection: fixture.selection,
        }),
      );
      expect(replayed).toStrictEqual(accepted);
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, {
            source: fixture.source,
            request: { ...fixture.request, replaces_existing: true },
            selection: fixture.selection,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_REQUEST_CONFLICT' });
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, {
            source: fixture.source,
            request: {
              ...fixture.request,
              request_id: randomUUID(),
              settings_sha256: '0'.repeat(64),
            },
            selection: fixture.selection,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SOURCE_STALE' });
      expect(
        (
          await api.transaction(async (tx) => {
            await tx.execute(sql`SELECT set_config('malm.org_id', ${randomUUID()}, true)`);
            return tx.execute(sql`SELECT id FROM malm.analyses`);
          })
        ).rows,
      ).toStrictEqual([]);
      await expect(
        model.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
          await tx.execute(sql`UPDATE malm.analyses SET status='running'`);
        }),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, accepted.id));
      await fixture.tenant((client) => cancelAnalysis(client, row));
      const claimed = await claimAnalysis(controller, row, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      const scope = analysisControllerScope(claimed, fixture.controller);
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      await expect(
        freezeAnalysisInput(
          controller,
          { ...scope, controller_id: randomUUID() },
          'b'.repeat(64),
          entry,
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_OWNER_LOST' });
      await finishAnalysis(controller, scope, { status: 'cancelled', released: true });
      expect(await executionRows(fixture)).toStrictEqual(original);
    });
    test('organization status alone gates admission without a watcher freshness write', async () => {
      const fixture = await seed();
      await admin.execute(
        sql`UPDATE malm.organizations SET status='suspended' WHERE id=${fixture.org}`,
      );
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, {
            source: fixture.source,
            request: fixture.request,
            selection: fixture.selection,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ORG_SUSPENDED' });
      await expect(
        model.transaction(async (client) => {
          await client.execute(sql`SELECT set_config('malm.org_id', ${randomUUID()}, true)`);
          return admitAnalysis(client, fixture.org, {
            source: fixture.source,
            request: fixture.request,
            selection: fixture.selection,
          });
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(
        (
          await admin.execute(
            sql`SELECT count(*)::int AS count FROM malm.analyses WHERE org_id=${fixture.org}`,
          )
        ).rows,
      ).toStrictEqual([{ count: 0 }]);
      await admin.execute(
        sql`UPDATE malm.organizations SET status='active' WHERE id=${fixture.org}`,
      );
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, {
          source: fixture.source,
          request: fixture.request,
          selection: fixture.selection,
        }),
      );
      expect(accepted.id).not.toBe(fixture.request.request_id);
      expect(
        (
          await admin.execute(
            sql`SELECT count(*)::int AS count FROM malm.analyses WHERE org_id=${fixture.org}`,
          )
        ).rows,
      ).toStrictEqual([{ count: 1 }]);
    });
    test('a retry after uncertain recovery keeps the same request and leaves source rows intact', async () => {
      const fixture = await seed();
      const trial = fixture.input.trials[0];
      expect.assert(trial);
      await admin.execute(
        sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status)
        VALUES(${fixture.org},${fixture.execution},${trial.entry.trial_id},${trial.entry.attempt},${randomUUID()},${'a'.repeat(64)},0,${trial.entry.coding_agent_index},${trial.entry.repetition},'completed')`,
      );
      const original = await executionRows(fixture);
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, {
          source: fixture.source,
          request: fixture.request,
          selection: fixture.selection,
        }),
      );
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, accepted.id));
      const requested = async () =>
        (
          await admin.execute(
            sql`SELECT request_sha256,settings_sha256,source FROM malm.analyses WHERE id=${accepted.id}`,
          )
        ).rows;
      const attempts = async () => ({
        count: (
          await admin.execute(
            sql`SELECT count(*)::int AS count FROM malm.attempts WHERE execution_id=${fixture.execution}`,
          )
        ).rows[0]?.['count'],
        rows: (
          await admin.execute(
            sql`SELECT to_jsonb(t) AS attempt FROM malm.attempts t WHERE execution_id=${fixture.execution} ORDER BY trial_id,attempt`,
          )
        ).rows,
      });
      const claimed = await claimAnalysis(controller, row, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      await finishAnalysis(controller, analysisControllerScope(claimed, fixture.controller), {
        status: 'recovery_required',
      });
      const requestBeforeReplay = await requested();
      const attemptsBeforeReplay = await attempts();
      expect(attemptsBeforeReplay.count).toBe(1);
      const retried = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, {
          source: fixture.source,
          request: fixture.request,
          selection: fixture.selection,
        }),
      );
      expect({
        id: retried.id,
        status: retried.status,
        source: retried.source_sha256,
      }).toStrictEqual({
        id: accepted.id,
        status: 'recovery_required',
        source: accepted.source_sha256,
      });
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, {
            source: fixture.source,
            request: { ...fixture.request, request_id: randomUUID() },
            selection: fixture.selection,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_ACTIVE' });
      expect(
        (
          await admin.execute(
            sql`SELECT count(*)::int AS count FROM malm.analyses WHERE execution_id=${fixture.execution}`,
          )
        ).rows,
      ).toStrictEqual([{ count: 1 }]);
      expect(await requested()).toStrictEqual(requestBeforeReplay);
      expect(await attempts()).toStrictEqual(attemptsBeforeReplay);
      expect(await executionRows(fixture)).toStrictEqual(original);
    });
  },
);
