import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import { expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  apiErrorResponseSchema,
  canonicalJson,
  jsonObjectSchema,
  parseJson,
  toJsonValue,
} from '@malm/contracts';
import {
  analysisStatusSchema,
  controllerActionClaimSchema,
  controllerExecutionActionSchema,
} from '@malm/eval-contracts';
import { buildServers } from '../../../apps/api/src/server.ts';
import { analysisReceiptSchema } from '../../../apps/cli/src/api-client/evals/analysis/analysis.schema.ts';
import { analyses } from '../../../apps/api/src/evals/database/tables/analyses.ts';
import { executionResourcesFor } from '../../../apps/api/src/evals/executions/admission.ts';
import {
  dbUrl,
  openDisposablePostgres,
  runCli,
} from '../../support/disposable-postgres.fixture.ts';
import { startFakeS3 } from '../../support/object-storage.fixture.ts';
import { analysisFixture } from './analysis.fixture.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import { unusedBuiltIn } from '../../../apps/api/src/auth/built-in/unused.fixture.ts';

test.skipIf(!dbUrl)(
  'packaged CLI submits a tenant-scoped analysis through HTTP and PostgreSQL',
  async ({ onTestFinished }) => {
    const database = await openDisposablePostgres('analysis-submission');
    onTestFinished(database.close);
    const api = await database.connect('malm_api');
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'malm-analysis-submission-')));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const fixture = await analysisFixture(directory);
    const { org, evaluation, execution, source, trialSelection } = fixture;
    const { config, manifest, checkpoint } = source;
    const { request_id } = manifest;
    const scope = controllerActionClaimSchema.strip().parse(manifest);
    const otherOrg = randomUUID();
    const apiKey = 'malm_analysis-submission-fixture';
    const otherKey = 'malm_analysis-other-fixture';
    const principals = new Map([
      [apiKey, { actor: { kind: 'api-key' as const, id: 'key_analysis' }, org_id: org }],
      [otherKey, { actor: { kind: 'api-key' as const, id: 'key_other' }, org_id: otherOrg }],
    ]);
    await enrollOrganization(database.admin, org);
    await enrollOrganization(database.admin, otherOrg);
    await database.admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id)
      VALUES (${evaluation}::uuid,${org}::uuid,${JSON.stringify(config)}::jsonb,'api-key','key_analysis')`,
    );
    const resources = executionResourcesFor(config, trialSelection.count);
    const entry = fixture.input.trials[0]?.entry;
    expect.assert(
      manifest.result_pages && entry?.checkpoint,
      'Fixture requires one captured trial.',
    );
    const { trial_id, scenario_id, coding_agent_index, repetition, attempt } = entry;
    const action = controllerExecutionActionSchema.parse({
      protocol: 'controller_execution_action_v1',
      scope,
      phase: 'report',
      state: 'finished',
      artifact_sha256: 'c'.repeat(64),
      report: {
        before_ordinal: 0,
        head: manifest.result_pages,
        final_checkpoint: checkpoint,
        entries: manifest.result_entries,
        bytes: checkpoint.bytes + manifest.result_pages.bytes,
        operations: 2,
        inflight: null,
      },
      resources,
      lease_expires_at: fixture.run.finished_at,
    });
    const work = {
      action: 'execute',
      action_revision: manifest.action_revision,
      request_id,
      request_hash: manifest.input_sha256,
      state: 'finished',
      requested_by: { kind: 'api-key', id: 'key_analysis' },
      requested_at: fixture.run.created_at,
    };
    await database.admin.execute(sql`INSERT INTO malm.executions
      (id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,materialized_count,
       is_materialized,created_by_kind,created_by_id)
      VALUES (${execution}::uuid,${org}::uuid,${evaluation}::uuid,${JSON.stringify(config)}::jsonb,
        ${JSON.stringify({ key: 'fixture/inputs', sha256: manifest.input_sha256, bytes: 100, revision: 1 })}::jsonb,
        ${JSON.stringify({ manifest: toJsonValue(trialSelection), trials: [{ trial_id, scenario_id, coding_agent_index, repetition, attempt }] })}::jsonb,
        'completed',${request_id}::uuid,${trialSelection.count},true,'api-key','key_analysis')`);
    await database.admin.execute(sql`INSERT INTO malm.execution_requests
      (id,execution_id,org_id,kind,request,resources,request_sha256)
      VALUES (${request_id}::uuid,${execution}::uuid,${org}::uuid,'submit',
        ${JSON.stringify(work)}::jsonb,${JSON.stringify(resources)}::jsonb,${manifest.input_sha256})`);
    await database.admin.execute(sql`INSERT INTO malm.execution_states
      (execution_id,org_id,action,preparation,checkpoint,result_head)
      VALUES (${execution}::uuid,${org}::uuid,${toJsonValue(action)}::jsonb,
        ${toJsonValue(fixture.run.candidate)}::jsonb,${toJsonValue(checkpoint)}::jsonb,
        ${toJsonValue({ ...scope, protocol: 'controller_execution_results_v1', manifest_sha256: checkpoint.sha256, checkpoint, status: manifest.status })}::jsonb)`);

    const bucket = 'analysis-submission';
    const s3 = await startFakeS3(bucket);
    onTestFinished(s3.close);
    for (const [key, bytes] of [
      [checkpoint.key, canonicalJson(toJsonValue(manifest)).bytes],
      [manifest.result_pages.key, fixture.page.bytes],
      [entry.checkpoint.key, fixture.native.bytes],
    ] as const) {
      const seeded = await fetch(`${s3.config.endpoint}/${bucket}/${key}`, {
        method: 'PUT',
        body: Buffer.from(bytes),
        signal: AbortSignal.timeout(5000),
      });
      expect(seeded.status).toBe(200);
    }
    const servers = await buildServers({
      ...unusedBuiltIn,
      pool: api,
      storage: { store: s3.store, bucket },
      verifyBuiltInApiKey: (key) => {
        const principal = principals.get(key);
        if (!principal) {
          return Promise.reject(new Error('Unknown fixture API key.'));
        }
        return Promise.resolve(principal);
      },
    });
    onTestFinished(async () => {
      await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
      await servers.telemetry.shutdown();
    });
    const origin = await servers.publicApi.listen({ host: '127.0.0.1', port: 0 });

    const receiptPath = join(directory, 'analysis-request.json');
    const submitted = await runCli(
      origin,
      [
        'analysis',
        'start',
        '--evaluation',
        evaluation,
        '--execution',
        execution,
        '--yes',
        '--receipt',
        receiptPath,
      ],
      { cwd: directory, env: { HOME: directory, MALM_HOME: directory, MALM_API_KEY: apiKey } },
    );
    expect(submitted.code, submitted.stdout || submitted.stderr).toBe(0);
    expect(submitted.stderr).toBe('');
    const output = jsonObjectSchema.parse(parseJson(submitted.stdout));
    const data = jsonObjectSchema.parse(output['data']);
    const accepted = analysisStatusSchema.parse(data['analysis']);
    const receipt = analysisReceiptSchema.parse(parseJson(await readFile(receiptPath, 'utf8')));
    const request = receipt.request;
    expect(receipt).toMatchObject({
      origin,
      organization_id: org,
      evaluation_id: evaluation,
      execution_id: execution,
      source: 'finalized',
    });
    expect(request).toStrictEqual({
      request_id: request.request_id,
      baseline_sha256: checkpoint.sha256,
      settings_sha256: accepted.settings_sha256,
      reviewer_index: 0,
      replaces_existing: false,
    });
    expect(output).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      data: {
        dry_run: false,
        analysis: accepted,
        receipt_path: receiptPath,
        source: 'finalized',
        baseline_sha256: checkpoint.sha256,
      },
      next: `malm analysis show --evaluation ${evaluation} --execution ${execution} --analysis ${accepted.id}`,
    });
    expect(accepted).toMatchObject({
      evaluation_id: evaluation,
      execution_id: execution,
      source_request_id: request_id,
      source_sha256: checkpoint.sha256,
      status: 'queued',
    });

    const readRows = () => database.admin.select().from(analyses);
    const rows = await readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: accepted.id,
      org_id: org,
      execution_id: execution,
      request_id: request.request_id,
      request_sha256: canonicalJson(toJsonValue({ org, evaluation, execution, ...request })).hash,
      reviewer_index: request.reviewer_index,
      replaces_existing: request.replaces_existing,
      settings_sha256: request.settings_sha256,
      status: 'queued',
    });
    expect(rows[0]?.source).toStrictEqual(source);

    const executionPath = (tenant: string) =>
      `${origin}/v1/orgs/${tenant}/executions/${execution}/analyses`;
    const analysisPath = (tenant: string) => `${origin}/v1/orgs/${tenant}/analyses`;
    const ownerRead = await fetch(`${analysisPath(org)}/${accepted.id}`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    expect(ownerRead.status).toBe(200);
    expect(analysisStatusSchema.parse(await ownerRead.json())).toStrictEqual(accepted);
    const foreignHeaders = { authorization: `Bearer ${otherKey}` };
    const foreignIdentity = await fetch(`${origin}/v1/me`, {
      headers: foreignHeaders,
      signal: AbortSignal.timeout(5000),
    });
    expect(foreignIdentity.status).toBe(200);
    expect(await foreignIdentity.json()).toMatchObject({ organization: { id: otherOrg } });
    for (const response of [
      await fetch(`${analysisPath(org)}/${accepted.id}`, {
        headers: foreignHeaders,
        signal: AbortSignal.timeout(5000),
      }),
      await fetch(`${analysisPath(otherOrg)}/${accepted.id}`, {
        headers: foreignHeaders,
        signal: AbortSignal.timeout(5000),
      }),
      await fetch(executionPath(otherOrg), {
        method: 'POST',
        headers: { ...foreignHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ ...request, request_id: randomUUID() }),
        signal: AbortSignal.timeout(5000),
      }),
    ]) {
      expect(response.status).toBe(404);
      expect(apiErrorResponseSchema.parse(await response.json()).error.code).toBe('NOT_FOUND');
    }
    expect(await readRows()).toStrictEqual(rows);
  },
  60000,
);
