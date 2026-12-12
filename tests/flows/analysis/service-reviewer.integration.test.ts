import { describe, expect, test, vi } from 'vitest';
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { sha256 } from '@malm/contracts';
import {
  analysisSourceIdentity,
  controllerSavedReviewerSchema,
  kubernetesReviewerResources,
  modelRouteForAgent,
} from '@malm/eval-contracts';
import {
  admitAnalysis,
  cancelAnalysis,
  readAnalysis,
} from '../../../apps/api/src/evals/analysis/admission.ts';
import {
  analysisControllerScope,
  analysisReviewerContext,
  claimAnalysis,
  freezeAnalysisInput,
  finishAnalysis,
  reserveAnalysisPublication,
} from '../../../apps/api/src/evals/analysis/controller.ts';
import {
  pinAnalysisReviewer,
  requestAnalysisPlacement,
  recordAnalysisSandbox,
  launchAnalysisReviewer,
  stopAnalysisReviewer,
  releaseAnalysisReviewer,
} from '../../../apps/api/src/evals/analysis/reviewer.ts';
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandboxRecord,
  launchOf,
} from '../../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { bindControllerModelGrant } from '../../../apps/api/src/evals/executions/controller/model-grant.ts';
import { createModelGateway } from '../../../apps/api/src/evals/model-gateway/gateway.ts';
import { stageAnalysisInputs } from '../../../apps/api/src/evals/analysis/controller/inputs.ts';
import { stageCapturedFiles } from '../../../apps/api/src/evals/executions/controller/capture/transfers.ts';
import { dbUrl } from '../../support/disposable-postgres.fixture.ts';
import {
  admin,
  controller,
  model,
  forwarded,
  provider,
  useAnalysisService,
} from './service.fixture.ts';
import { seed } from './service.seed.fixture.ts';

vi.mock('../../../apps/api/src/evals/executions/controller/capture/transfers.ts', () => ({
  stageCapturedFiles: vi.fn<typeof stageCapturedFiles>(async () => {
    // The production helper creates its own directory but requires the parent to exist.
    const target = vi.mocked(stageCapturedFiles).mock.lastCall?.[3];
    expect.assert(target);
    expect((await stat(dirname(target))).mode & 0o777).toBe(0o700);
  }),
}));

describe.skipIf(!dbUrl)(
  'analysis with actual PostgreSQL roles and finite model HTTP: reviewer launch and release',
  () => {
    useAnalysisService();
    test('analyst nonce has its own model scope, one launch and acknowledged stop-before-release', async () => {
      const fixture = await seed();
      const accepted = await fixture.tenant((client) =>
        admitAnalysis(client, fixture.org, fixture.source, fixture.request, fixture.selection),
      );
      const row = await fixture.tenant((client) => readAnalysis(client, fixture.org, accepted.id));
      const claimed = await claimAnalysis(controller, row, fixture.controller, 'f'.repeat(64));
      expect.assert(claimed);
      const timing = async () => {
        const result = await controller.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
          return tx.execute(
            sql`SELECT claimed_at,launch_granted_at FROM malm.analyses WHERE id=${row.id}`,
          );
        });
        const [timingRow] = result.rows;
        expect.assert(timingRow);
        return timingRow;
      };
      const claimedTiming = await timing();
      expect(claimedTiming['claimed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      expect(claimedTiming).toStrictEqual({
        claimed_at: claimedTiming['claimed_at'],
        launch_granted_at: null,
      });
      expect.assert(await claimAnalysis(controller, claimed, fixture.controller, 'f'.repeat(64)));
      expect(await timing()).toStrictEqual(claimedTiming);
      const runtimeDirectory = join(dirname(fixture.root), 'runtime');
      await expect(stat(runtimeDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
      const staged = await stageAnalysisInputs(
        controller,
        fixture.store,
        'fixture',
        claimed,
        runtimeDirectory,
        new AbortController().signal,
      );
      expect(staged.trials).toStrictEqual(fixture.input.trials);
      expect(staged.inventory).toStrictEqual(fixture.selection.inventory);
      expect(fixture.preview.inventory).toStrictEqual(staged.inventory);
      expect(stageCapturedFiles).toHaveBeenCalledOnce();
      const scope = analysisControllerScope(claimed, fixture.controller),
        entry = fixture.input.trials[0]?.entry;
      expect.assert(entry);
      const anchor = {
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        scenario_id: entry.scenario_id,
        coding_agent_index: entry.coding_agent_index,
        repetition: entry.repetition,
      };
      // Rows frozen before FOUND-197 hold the whole trial record. They stay readable,
      // and a repeated freeze of the same selection is a no-op the caller accepts.
      const record = { ...anchor, execution_id: fixture.execution, status: 'queued' as const };
      await admin.execute(
        sql`UPDATE malm.analyses SET input_sha256=${'b'.repeat(64)}, anchor=${JSON.stringify(record)}::jsonb WHERE id=${claimed.id}`,
      );
      await freezeAnalysisInput(controller, scope, 'b'.repeat(64), record);
      await expect(freezeAnalysisInput(controller, scope, 'c'.repeat(64), record)).rejects.toThrow(
        'Frozen analysis input changed. Preserve the original capture.',
      );
      await expect(
        freezeAnalysisInput(controller, scope, 'b'.repeat(64), { ...record, repetition: 99 }),
      ).rejects.toThrow('Frozen analysis input changed. Preserve the original capture.');
      expect(
        (await fixture.tenant((client) => readAnalysis(client, fixture.org, claimed.id))).anchor,
      ).toStrictEqual(anchor);
      expect(analysisReviewerContext(scope)).not.toBe(
        analysisReviewerContext({ ...scope, org_id: randomUUID() }),
      );
      const intentId = randomUUID();
      const reviewer = controllerSavedReviewerSchema.parse({
        protocol: 'controller_saved_reviewer_v1',
        operation: {
          protocol: 'controller_kubernetes_v1',
          operation: 'place',
          directory: '/fixture/control',
          context_id: analysisReviewerContext(scope),
          scope: {
            org_id: row.org_id,
            execution_id: row.execution_id,
            request_id: row.id,
            controller_id: fixture.controller,
            controller_epoch: 1,
            trial_id: entry.trial_id,
            attempt: entry.attempt,
          },
          intent_id: intentId,
          environment: {
            kubeconfig: '/fixture/kubeconfig',
            namespace: 'malm-rehearsal',
            purpose: 'reviewer',
            controller_managed: true,
            image: 'fixture@sha256:' + 'f'.repeat(64),
            disk_mib: 1024,
            resources: kubernetesReviewerResources,
            allow_fixture: true,
          },
        },
        intent: kubernetesIntentRecord({
          protocol: 'kubernetes_attempt_v1',
          intent_id: intentId,
          pod_name: 'trial-' + analysisReviewerContext(scope).replaceAll('-', ''),
          namespace: 'malm-rehearsal',
          image: 'fixture@sha256:' + 'f'.repeat(64),
          artifact_sha256: 'f'.repeat(64),
          pod_spec_sha256: 'e'.repeat(64),
          created_at: new Date().toISOString(),
        }),
        identity: null,
        placement_requested: false,
        launch_requested: false,
        stop_proof: null,
        release_proof: null,
      });
      await pinAnalysisReviewer(controller, scope, { trial: entry.trial_id, reviewer });
      expect(await requestAnalysisPlacement(controller, scope, entry.trial_id)).toBe(true);
      const identity = {
        name: reviewer.intent.name,
        namespace: launchOf(reviewer.intent).namespace,
        uid: randomUUID(),
        disk_uid: randomUUID(),
        node_name: 'fixture',
        node_uid: randomUUID(),
        volume_uid: randomUUID(),
      };
      await recordAnalysisSandbox(controller, scope, {
        trial: entry.trial_id,
        sandbox: kubernetesSandboxRecord(identity, intentId),
      });
      const nonce = randomBytes(32).toString('base64url');
      const agent = fixture.source.config.agents[0];
      expect.assert(agent);
      const route = {
        runtime: 'kubernetes_v1' as const,
        purpose: 'analysis' as const,
        org_id: fixture.org,
        execution_id: fixture.execution,
        request_id: row.id,
        controller_id: fixture.controller,
        controller_epoch: 1,
        trial_id: entry.trial_id,
        attempt: 2,
        ...modelRouteForAgent(agent),
      };
      await bindControllerModelGrant(controller, {
        scope: route,
        nonceSha256: sha256(Buffer.from(nonce)),
        create: true,
      });
      await expect(launchAnalysisReviewer(controller, scope)).rejects.toThrow(/unavailable/u);
      await reserveAnalysisPublication(controller, scope, 4096, 16);
      await launchAnalysisReviewer(controller, scope);
      const launchedTiming = await timing();
      expect(launchedTiming['launch_granted_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      expect(launchedTiming).toStrictEqual({
        claimed_at: claimedTiming['claimed_at'],
        launch_granted_at: launchedTiming['launch_granted_at'],
      });
      await expect(launchAnalysisReviewer(controller, scope)).rejects.toThrow(/may already/u);
      expect(await timing()).toStrictEqual(launchedTiming);
      const endpoint = provider.address();
      expect.assert(endpoint && typeof endpoint !== 'string');
      const gateway = createModelGateway(
        model,
        {
          signingKey: 's'.repeat(32),
          providers: [
            {
              provider: 'openai',
              operation: 'responses',
              providerUrl: `http://127.0.0.1:${String(endpoint.port)}/v1/responses`,
              providerKey: 'finite-fixture',
              allowedModels: ['model-a'],
            },
          ],
        },
        undefined,
        model,
      );
      const payload = JSON.stringify({
        model: 'model-a',
        input: 'Analyze saved evidence',
        max_output_tokens: 32,
      });
      const response = await gateway.forward(
        nonce,
        Readable.from([Buffer.from(payload)]),
        undefined,
        'responses',
      );
      let body = '';
      for await (const chunk of response.body) {
        body += String(chunk);
      }
      expect({ body, requests: forwarded }).toStrictEqual({
        body: '{"id":"finite-fixture","output":[]}',
        requests: 1,
      });
      const pendingResponse = await gateway.forward(
        nonce,
        Readable.from([Buffer.from(payload.replace('evidence', 'other evidence'))]),
        undefined,
        'responses',
      );
      await finished(pendingResponse.body.resume());
      const cancellation = await fixture.tenant(async (client) =>
        cancelAnalysis(client, await readAnalysis(client, fixture.org, row.id)),
      );
      expect(cancellation.cancel_requested_at).not.toBeNull();
      await expect(
        gateway.forward(
          nonce,
          Readable.from([Buffer.from(payload.replace('evidence', 'new evidence'))]),
          undefined,
          'responses',
        ),
      ).rejects.toMatchObject({ code: 'MODEL_SCOPE_INVALID' });
      const proof = {
        proof: kubernetesProofRecord({
          identity,
          workspace_absent: true,
          observed_at: new Date().toISOString(),
          acknowledgement_sha256: 'a'.repeat(64),
        }),
        acknowledgementSha256: 'a'.repeat(64),
      };
      await expect(
        releaseAnalysisReviewer(controller, scope, { trial: entry.trial_id, release: proof }),
      ).rejects.toThrow(/Retain analysis storage/u);
      const output = {
        key: `orgs/${fixture.org}/evaluations/${fixture.evaluation}/executions/${fixture.execution}/analyses/${row.id}/manifests/${'a'.repeat(64)}`,
        sha256: 'a'.repeat(64),
        bytes: 100,
      };
      await stopAnalysisReviewer(controller, scope, {
        trial: entry.trial_id,
        proof: kubernetesProofRecord({
          identity,
          node_runtime_absent: true,
          observed_at: new Date().toISOString(),
        }),
      });
      await finishAnalysis(controller, scope, { status: 'cancelled', output });
      const committedTiming = async () => {
        const result = await controller.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${fixture.org}, true)`);
          return tx.execute(sql`SELECT output_committed_at FROM malm.analyses WHERE id=${row.id}`);
        });
        return result.rows[0];
      };
      const committed = await committedTiming();
      expect(committed?.['output_committed_at']).toMatch(/^\d{4}-\d{2}-\d{2} /u);
      await releaseAnalysisReviewer(controller, scope, { trial: entry.trial_id, release: proof });
      expect(await committedTiming()).toStrictEqual(committed);
      expect(await timing()).toStrictEqual(launchedTiming);
      const reused = await fixture.tenant(async (client) =>
        readAnalysis(client, fixture.org, row.id),
      );
      expect({
        released: Boolean(reused.released_at),
        source: analysisSourceIdentity(reused.source).sha256,
        usage: (
          await admin.execute(
            sql`SELECT purpose,count(*)::int AS count FROM malm.model_calls WHERE execution_id=${fixture.execution} GROUP BY purpose`,
          )
        ).rows,
      }).toStrictEqual({
        released: true,
        source: fixture.source.checkpoint.sha256,
        usage: [{ purpose: 'analysis', count: 2 }],
      });
    });
    test('an absence proof settles only an analysis reviewer that never launched', async () => {
      const prepareRequestedReviewer = async () => {
        const fixture = await seed();
        const accepted = await fixture.tenant((client) =>
          admitAnalysis(client, fixture.org, fixture.source, fixture.request, fixture.selection),
        );
        const row = await fixture.tenant((client) =>
          readAnalysis(client, fixture.org, accepted.id),
        );
        const claimed = await claimAnalysis(controller, row, fixture.controller, 'f'.repeat(64));
        expect.assert(claimed);
        const scope = analysisControllerScope(claimed, fixture.controller),
          entry = fixture.input.trials[0]?.entry;
        expect.assert(entry);
        await freezeAnalysisInput(controller, scope, 'b'.repeat(64), entry);
        const intentId = randomUUID();
        const image = 'fixture@sha256:' + 'f'.repeat(64);
        const reviewer = controllerSavedReviewerSchema.parse({
          protocol: 'controller_saved_reviewer_v1',
          operation: {
            protocol: 'controller_kubernetes_v1',
            operation: 'place',
            directory: '/fixture/control',
            context_id: analysisReviewerContext(scope),
            scope: {
              org_id: row.org_id,
              execution_id: row.execution_id,
              request_id: row.id,
              controller_id: fixture.controller,
              controller_epoch: 1,
              trial_id: entry.trial_id,
              attempt: entry.attempt,
            },
            intent_id: intentId,
            environment: {
              kubeconfig: '/fixture/kubeconfig',
              namespace: 'malm-rehearsal',
              purpose: 'reviewer',
              controller_managed: true,
              image,
              disk_mib: 1024,
              resources: kubernetesReviewerResources,
              allow_fixture: true,
            },
          },
          intent: kubernetesIntentRecord({
            protocol: 'kubernetes_attempt_v1',
            intent_id: intentId,
            pod_name: 'trial-' + analysisReviewerContext(scope).replaceAll('-', ''),
            namespace: 'malm-rehearsal',
            image,
            artifact_sha256: 'f'.repeat(64),
            pod_spec_sha256: 'e'.repeat(64),
            created_at: new Date().toISOString(),
          }),
          identity: null,
          placement_requested: false,
          launch_requested: false,
          stop_proof: null,
          release_proof: null,
        });
        await pinAnalysisReviewer(controller, scope, { trial: entry.trial_id, reviewer });
        expect(await requestAnalysisPlacement(controller, scope, entry.trial_id)).toBe(true);
        return { accepted, scope, entry, reviewer };
      };
      const absence = {
        placement: 'absent' as const,
        identity: null,
        workspace_absent: true as const,
        observed_at: new Date().toISOString(),
      };
      const proof = kubernetesProofRecord(absence);
      const absent = { proof, absent: true as const };
      // A recorded node identity, or a launched reviewer, is never settled by absence.
      const launched = await prepareRequestedReviewer();
      const launchedIntent = launchOf(launched.reviewer.intent);
      const podIdentity = {
        namespace: launchedIntent.namespace,
        name: launchedIntent.pod_name,
        uid: randomUUID(),
        disk_uid: randomUUID(),
        node_name: 'fixture',
        node_uid: randomUUID(),
        volume_uid: randomUUID(),
      };
      await recordAnalysisSandbox(controller, launched.scope, {
        trial: launched.entry.trial_id,
        sandbox: kubernetesSandboxRecord(podIdentity, launchedIntent.intent_id),
      });
      await expect(
        releaseAnalysisReviewer(controller, launched.scope, {
          trial: launched.entry.trial_id,
          release: {
            proof: kubernetesProofRecord({ ...absence, identity: podIdentity }),
            absent: true,
          },
        }),
      ).rejects.toThrow(/Retain analysis storage/u);
      await reserveAnalysisPublication(controller, launched.scope, 4096, 16);
      await launchAnalysisReviewer(controller, launched.scope);
      await expect(
        releaseAnalysisReviewer(controller, launched.scope, {
          trial: launched.entry.trial_id,
          release: absent,
        }),
      ).rejects.toThrow(/Retain analysis storage/u);

      const { accepted, scope, entry, reviewer } = await prepareRequestedReviewer();
      // Another identity keeps the original refusal.
      await expect(
        releaseAnalysisReviewer(controller, scope, {
          trial: entry.trial_id,
          release: {
            proof: kubernetesProofRecord({
              ...absence,
              identity: {
                namespace: launchOf(reviewer.intent).namespace,
                name: reviewer.intent.name,
                uid: randomUUID(),
                disk_uid: randomUUID(),
              },
            }),
            absent: true,
          },
        }),
      ).rejects.toThrow(/Retain analysis storage/u);
      expect(
        await releaseAnalysisReviewer(controller, scope, {
          trial: entry.trial_id,
          release: absent,
        }),
      ).toStrictEqual(proof);
      expect(
        (
          await admin.execute(
            sql`SELECT released_at IS NOT NULL AS released,reviewer->'release_proof' AS proof FROM malm.analyses WHERE id=${accepted.id}`,
          )
        ).rows,
      ).toStrictEqual([{ released: true, proof }]);
      // The idempotent retry returns the recorded proof.
      expect(
        await releaseAnalysisReviewer(controller, scope, {
          trial: entry.trial_id,
          release: absent,
        }),
      ).toStrictEqual(proof);
    });
  },
);
