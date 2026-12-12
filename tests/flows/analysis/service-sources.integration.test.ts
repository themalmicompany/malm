import { describe, expect, test, vi } from 'vitest';
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import type { ObjectStore } from '@malm/object-storage';
import { analysisStatusSchema } from '@malm/eval-contracts';
import {
  analysisOverview,
  newerAnalysisStatuses,
  publicAnalysis,
  readAnalysis,
  readAnalysisByRequest,
} from '../../../apps/api/src/evals/analysis/admission.ts';
import { admitAnalysis } from '../../../apps/api/src/evals/analysis/admit.ts';
import { selectAnalysisInventory } from '../../../apps/api/src/evals/analysis/selection.ts';
import {
  analysisControllerScope,
  claimAnalysis,
  freezeAnalysisInput,
  finishAnalysis,
  grantAnalysisTransfer,
  reserveAnalysisPublication,
} from '../../../apps/api/src/evals/analysis/controller.ts';
import { readySourceAround } from './analysis.fixture.ts';
import { stageAnalysisInputs } from '../../../apps/api/src/evals/analysis/controller/inputs.ts';
import { stageCapturedFiles } from '../../../apps/api/src/evals/executions/controller/capture/transfers.ts';
import { dbUrl } from '../../support/disposable-postgres.fixture.ts';
import { admin, controller, useAnalysisService } from './service.fixture.ts';
import {
  seed,
  insertReady,
  executionRows,
  analysisCount,
  grantCount,
} from './service.seed.fixture.ts';

vi.mock('../../../apps/api/src/evals/executions/controller/capture/transfers.ts', () => ({
  stageCapturedFiles: vi.fn<typeof stageCapturedFiles>(async () => {
    // The production helper creates its own directory but requires the parent to exist.
    const target = vi.mocked(stageCapturedFiles).mock.lastCall?.[3];
    expect.assert(target);
    expect((await stat(dirname(target))).mode & 0o777).toBe(0o700);
  }),
}));

describe.skipIf(!dbUrl)(
  'analysis with actual PostgreSQL roles and finite model HTTP: sources and staging',
  () => {
    useAnalysisService();
    test('matching success is reused and remains visible after a failed replacement; changed heads become stale', async () => {
      const fixture = await seed();
      const replies = await Promise.all(
        [1, 2].map(() =>
          fixture.tenant((client) =>
            admitAnalysis(client, fixture.org, {
              source: fixture.source,
              request: fixture.request,
              selection: fixture.selection,
            }),
          ),
        ),
      );
      expect(replies[0]).toStrictEqual(replies[1]);
      const original = await fixture.tenant((client) =>
        readAnalysisByRequest(
          client,
          { org: fixture.org, evaluation: fixture.evaluation, execution: fixture.execution },
          fixture.request.request_id,
        ),
      );
      const claimed = await claimAnalysis(controller, original, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      const scope = analysisControllerScope(claimed, fixture.controller);
      const entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      await grantAnalysisTransfer(controller, scope, 1024, 1);
      const transferUsage = async () => {
        const result = await controller.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
          return tx.execute(
            sql`SELECT bytes::int AS bytes,operations::int AS operations,reserved_bytes::int AS reserved_bytes,reserved_operations::int AS reserved_operations FROM malm.analyses WHERE id=${original.id}`,
          );
        });
        return result.rows[0];
      };
      expect(await transferUsage()).toStrictEqual({
        bytes: 1024,
        operations: 1,
        reserved_bytes: 0,
        reserved_operations: 0,
      });
      await expect(grantAnalysisTransfer(controller, scope, 2 * 1024 ** 3, 1)).rejects.toThrow(
        'Analysis transfer allowance exhausted.',
      );
      await reserveAnalysisPublication(controller, scope, 4096, 16);
      await reserveAnalysisPublication(controller, scope, 4096, 16);
      await grantAnalysisTransfer(controller, scope, 512, 2, true);
      expect(await transferUsage()).toStrictEqual({
        bytes: 1536,
        operations: 3,
        reserved_bytes: 3584,
        reserved_operations: 14,
      });
      const selection = {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_id: entry.scenario_id,
        coding_agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
      };
      // The controller passes a whole trial record; only the selection is stored.
      const trialRecord = {
        ...selection,
        execution_id: fixture.execution,
        status: 'queued' as const,
      };
      await freezeAnalysisInput(controller, scope, 'b'.repeat(64), trialRecord);
      expect(
        (
          await controller.transaction(async (tx) => {
            await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
            return tx.execute(sql`SELECT anchor FROM malm.analyses WHERE id=${original.id}`);
          })
        ).rows,
      ).toStrictEqual([{ anchor: selection }]);
      const output = {
        key: `orgs/${fixture.org}/evaluations/${fixture.evaluation}/executions/${fixture.execution}/analyses/${original.id}/manifests/${'a'.repeat(64)}`,
        sha256: 'a'.repeat(64),
        bytes: 100,
      };
      // The baseline drops the old analysis trigger; its output-prefix rule is rejected here.
      await expect(
        finishAnalysis(controller, scope, {
          status: 'completed',
          output: {
            ...output,
            key: `orgs/${fixture.org}/evaluations/${fixture.evaluation}/manifests/x`,
          },
        }),
      ).rejects.toThrow(/ANALYSIS_OUTPUT_INVALID/u);
      await finishAnalysis(controller, scope, { status: 'completed', output });
      const committedTiming = async () => {
        const result = await controller.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
          return tx.execute(
            sql`SELECT output_committed_at FROM malm.analyses WHERE id=${original.id}`,
          );
        });
        return result.rows[0];
      };
      const committed = await committedTiming();
      expect(committed?.['output_committed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      await finishAnalysis(controller, scope, { status: 'completed', output, released: true });
      expect(await committedTiming()).toStrictEqual(committed);
      expect(await transferUsage()).toStrictEqual({
        bytes: 1536,
        operations: 3,
        reserved_bytes: 0,
        reserved_operations: 0,
      });
      const reused = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, {
          source: fixture.source,
          request: {
            ...fixture.request,
            request_id: randomUUID(),
          },
          selection: fixture.selection,
        }),
      );
      expect(reused.released_at).not.toBeNull();
      expect({
        reused: reused.reused_analysis_id,
        output: reused.output,
      }).toStrictEqual({ reused: original.id, output });
      const reusedRow = await fixture.tenant((client) =>
        readAnalysis(client, fixture.org, reused.id),
      );
      expect({
        claimed_at: reusedRow.claimed_at,
        launch_granted_at: reusedRow.launch_granted_at,
        output_committed_at: reusedRow.output_committed_at,
      }).toStrictEqual({ claimed_at: null, launch_granted_at: null, output_committed_at: null });
      const fresh = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, {
          source: fixture.source,
          request: {
            ...fixture.request,
            request_id: randomUUID(),
            replaces_existing: true,
          },
          selection: fixture.selection,
        }),
      );
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, fresh.id));
      const failed = await claimAnalysis(controller, row, fixture.controller, 'f'.repeat(64));
      expect.assert(failed);
      await finishAnalysis(controller, analysisControllerScope(failed, fixture.controller), {
        status: 'error',
        released: true,
      });
      const failedRow = await fixture.tenant((client) =>
        readAnalysis(client, fixture.org, fresh.id),
      );
      expect({
        claimed: failedRow.claimed_at !== null,
        launch_granted_at: failedRow.launch_granted_at,
        output_committed_at: failedRow.output_committed_at,
      }).toStrictEqual({ claimed: true, launch_granted_at: null, output_committed_at: null });
      const overview = await fixture.tenant((client) =>
        analysisOverview(client, {
          org: fixture.org,
          evaluation: fixture.evaluation,
          execution: fixture.execution,
        }),
      );
      expect({
        latest: overview.latest?.id,
        success: overview.matching_success?.id,
      }).toStrictEqual({ latest: fresh.id, success: reused.id });
      // The browser view labels the earlier success from later work by the same reviewer only.
      expect(
        await fixture.tenant(async (client) => ({
          reused: await newerAnalysisStatuses(
            client,
            await readAnalysis(client, fixture.org, reused.id),
          ),
          failed: await newerAnalysisStatuses(client, failedRow),
        })),
      ).toStrictEqual({ reused: ['error'], failed: [] });
      await admin.execute(
        sql`UPDATE malm.execution_states SET result_head=jsonb_build_object('manifest_sha256',${'0'.repeat(64)}::text) WHERE org_id=${fixture.org} AND execution_id=${fixture.execution}`,
      );
      const stale = await fixture.tenant((client) =>
        analysisOverview(client, {
          org: fixture.org,
          evaluation: fixture.evaluation,
          execution: fixture.execution,
        }),
      );
      expect({
        sourceCurrent: stale.latest?.is_source_current,
        success: stale.matching_success,
      }).toStrictEqual({ sourceCurrent: false, success: null });
    });
    test('admission rejects an inventory from another source and staging rejects a replaced source', async () => {
      const fixture = await seed();
      await expect(
        fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, {
            source: fixture.source,
            request: fixture.request,
            selection: {
              ...fixture.selection,
              inventory: {
                ...fixture.selection.inventory,
                source_sha256: '0'.repeat(64),
              },
            },
          }),
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SELECTION_INVALID' });
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, {
          source: fixture.source,
          request: fixture.request,
          selection: fixture.selection,
        }),
      );
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, accepted.id));
      const claimed = await claimAnalysis(controller, row, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      await admin.execute(
        sql`UPDATE malm.execution_states SET result_head=jsonb_build_object('manifest_sha256',${'0'.repeat(64)}::text) WHERE org_id=${fixture.org} AND execution_id=${fixture.execution}`,
      );
      await expect(
        stageAnalysisInputs(
          controller,
          fixture.store,
          'fixture',
          claimed,
          join(dirname(fixture.root), 'stale-runtime'),
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SOURCE_STALE' });
    });
    test('a stored ready source stages an exact partial preparation and stays current across a finalized result', async () => {
      const fixture = await seed();
      const entry = fixture.readyInput.trials[0];
      expect.assert(entry);
      const stored = await insertReady(fixture);
      const claimed = await claimAnalysis(controller, stored, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      // A later finalized report does not stale an intentionally partial frozen source.
      await admin.execute(
        sql`UPDATE malm.execution_states SET result_head=jsonb_build_object('manifest_sha256',${'0'.repeat(64)}::text) WHERE org_id=${fixture.org} AND execution_id=${fixture.execution}`,
      );
      const execution = await executionRows(fixture);
      const directory = join(dirname(fixture.root), 'ready-runtime');
      const selection = await selectAnalysisInventory(
        fixture.store,
        'fixture',
        fixture.readySource,
        new AbortController().signal,
      );
      const preparation = await stageAnalysisInputs(
        controller,
        fixture.store,
        'fixture',
        claimed,
        directory,
        new AbortController().signal,
      );
      expect(preparation).toStrictEqual({
        protocol: 'analysis_prepare_v1',
        directory,
        analysis_id: claimed.id,
        source_sha256: fixture.readySelection.sha256,
        settings_sha256: fixture.input.settings_sha256,
        reviewer_index: 0,
        reviewer: fixture.readySource.config.agents[0],
        source: {
          kind: 'ready',
          scope: fixture.readySource.scope,
          selection: fixture.readySelection,
          entries: [entry.entry],
        },
        config: fixture.readySource.config,
        trials: [
          {
            directory: 'source-0',
            entry: entry.entry,
            source: entry.source,
            baseline: null,
          },
        ],
        unavailable: [],
        inventory: selection.inventory,
      });
      expect(selection.inventory.source_sha256).toBe(fixture.readySelection.sha256);
      expect(selection.inventory.unavailable).toStrictEqual([]);
      const status = await fixture.tenant((client) => publicAnalysis(client, claimed));
      expect({
        source_request_id: status.source_request_id,
        source_sha256: status.source_sha256,
        source_current: status.is_source_current,
        settings_current: status.is_settings_current,
        keys: Object.keys(status).toSorted(),
      }).toStrictEqual({
        source_request_id: fixture.readySource.scope.request_id,
        source_sha256: fixture.readySelection.sha256,
        source_current: true,
        settings_current: true,
        keys: Object.keys(analysisStatusSchema.shape).toSorted(),
      });
      expect(await executionRows(fixture)).toStrictEqual(execution);
    });
    test('a staged ready source rejects a changed request, a missing capture and a wrong-lineage checkpoint', async () => {
      const fixture = await seed();
      const stored = await insertReady(fixture);
      const claimed = await claimAnalysis(controller, stored, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      const directory = join(dirname(fixture.root), 'ready-runtime');
      const signal = new AbortController().signal;
      const staged = await stageAnalysisInputs(
        controller,
        fixture.store,
        'fixture',
        claimed,
        directory,
        signal,
      );
      const restaged = await stageAnalysisInputs(
        controller,
        fixture.store,
        'fixture',
        claimed,
        directory,
        signal,
      );
      expect(restaged).toStrictEqual(staged);
      expect(await analysisCount(fixture)).toBe(1);
      expect(await grantCount(fixture)).toBe(0);
      await admin.execute(
        sql`UPDATE malm.execution_requests SET request=jsonb_set(request,'{request_id}',to_jsonb(${randomUUID()}::text)) WHERE org_id=${fixture.org} AND id=${fixture.source.manifest.request_id}`,
      );
      await expect(
        stageAnalysisInputs(controller, fixture.store, 'fixture', claimed, directory, signal),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SOURCE_STALE' });
      await admin.execute(
        sql`UPDATE malm.execution_requests SET request=jsonb_set(request,'{request_id}',to_jsonb(${fixture.readySource.scope.request_id}::text)) WHERE org_id=${fixture.org} AND id=${fixture.source.manifest.request_id}`,
      );
      const missing = {
        ...fixture.store,
        readVerified: () => Promise.reject(new Error('missing capture')),
      } satisfies ObjectStore;
      await expect(
        stageAnalysisInputs(controller, missing, 'fixture', claimed, directory, signal),
      ).rejects.toThrow('missing capture');

      const changed = readySourceAround(fixture, (native) => {
        native.execution_id = randomUUID();
      });
      const checkpointSha = changed.source.entries[0]?.checkpoint?.sha256;
      expect.assert(checkpointSha);
      const lineage = await insertReady(fixture, changed.source);
      const lineageClaim = await claimAnalysis(
        controller,
        lineage,
        fixture.controller,
        'f'.repeat(64),
      );
      expect.assert(lineageClaim);
      const lineageStore = {
        ...fixture.store,
        readVerified: (reference: { sha256: string }) => {
          expect(reference.sha256).toBe(checkpointSha);
          return Promise.resolve(Readable.from([Buffer.from(changed.bytes)]));
        },
      } satisfies ObjectStore;
      await expect(
        stageAnalysisInputs(controller, lineageStore, 'fixture', lineageClaim, directory, signal),
      ).rejects.toMatchObject({ code: 'ANALYSIS_SELECTION_INVALID' });
    });
    test('a stored ready source is tenant scoped', async () => {
      const first = await seed();
      const second = await seed();
      const stored = await insertReady(first);
      await expect(
        second.tenant((client) => readAnalysis(client, first.org, stored.id)),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  },
);
