import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  openDatabase,
  withDatabaseSession,
  type Database,
} from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { readControllerAnalysisWaiting } from '../../apps/api/src/evals/executions/controller/monitoring.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

let url = '';
let suiteDatabase: SuiteDatabase | undefined;

describe.skipIf(!dbUrl)('analysis waiting age on actual isolated PostgreSQL', () => {
  let admin: Database;

  beforeAll(async () => {
    expect(process.env['MALM_KUBERNETES_REHEARSAL']).toBe('1');
    suiteDatabase = await createSuiteDatabase('monitoring');
    url = suiteDatabase.url;
    admin = openDatabase(url);
    await admin.execute(
      sql`DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='malm_api') THEN CREATE ROLE malm_api NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$`,
    );
    await migrate(url);
    const org = '83000000-0000-4000-8000-000000000011',
      evaluation = '83000000-0000-4000-8000-000000000012',
      execution = '83000000-0000-4000-8000-000000000013',
      base = '83000000-0000-4000-8000-000000000014',
      request = '83000000-0000-4000-8000-000000000015';
    await enrollOrganization(admin, org);
    await admin.execute(
      sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${evaluation}::uuid,${org}::uuid,${JSON.stringify({ evaluation_id: evaluation })}::jsonb,'api-key','fixture-key')`,
    );
    await admin.execute(
      sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,selection,status,current_request_id,created_by_kind,created_by_id) VALUES (${execution}::uuid,${org}::uuid,${evaluation}::uuid,${JSON.stringify({ evaluation_id: evaluation })}::jsonb,'{"manifest":null,"trials":[]}'::jsonb,'completed',${request}::uuid,'api-key','fixture-key')`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256) VALUES (${request}::uuid,${execution}::uuid,${org}::uuid,'submit','{}'::jsonb,'{}'::jsonb,${'a'.repeat(64)})`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_states(execution_id,org_id) VALUES (${execution}::uuid,${org}::uuid)`,
    );
    await admin.execute(
      sql`INSERT INTO malm.analyses(id,org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,model_budget,status,released_at) VALUES (${base}::uuid,${org}::uuid,${execution}::uuid,${request}::uuid,${'b'.repeat(64)},'{}'::jsonb,0,'{"kind":"claude","model":"claude-sonnet-5-5","auth":{"kind":"api-key","key_env":"ANTHROPIC_API_KEY"}}'::jsonb,'{"calls":0,"tokens":0}'::jsonb,'completed',now())`,
    );
  }, 30000);

  afterAll(async () => {
    await admin.$client.end();
    await suiteDatabase?.drop();
  });

  test('reports zero, the oldest single age, and the oldest of several as the controller role', async () => {
    await withDatabaseSession(admin, async (session) => {
      await session.execute(sql`BEGIN`);
      try {
        await session.execute(
          sql`UPDATE malm.analyses SET released_at=now() WHERE released_at IS NULL`,
        );
        await session.execute(sql`SET LOCAL ROLE malm_controller`);
        await expect(readControllerAnalysisWaiting(session)).resolves.toStrictEqual(0);

        await session.execute(sql`RESET ROLE`);
        await session.execute(sql`
          INSERT INTO malm.analyses
            (id,org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,model_budget,status,created_at,released_at,cancel_requested_at)
          SELECT '83000000-0000-4000-8000-000000000016'::uuid,a.org_id,a.execution_id,'83000000-0000-4000-8000-000000000017'::uuid,a.request_sha256,a.source,a.reviewer_index,a.reviewer_agent,a.model_budget,'queued',date_trunc('second',now())-interval '901 seconds',NULL,NULL
          FROM malm.analyses a
          WHERE a.released_at IS NOT NULL LIMIT 1
        `);
        await session.execute(sql`SET LOCAL ROLE malm_controller`);
        await expect(readControllerAnalysisWaiting(session)).resolves.toStrictEqual(901);

        await session.execute(sql`RESET ROLE`);
        await session.execute(sql`
          INSERT INTO malm.analyses
            (id,org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,model_budget,status,created_at,released_at,cancel_requested_at)
          SELECT '83000000-0000-4000-8000-000000000018'::uuid,a.org_id,a.execution_id,'83000000-0000-4000-8000-000000000019'::uuid,a.request_sha256,a.source,a.reviewer_index,a.reviewer_agent,a.model_budget,'preparing',date_trunc('second',now())-interval '1200 seconds',NULL,NULL
          FROM malm.analyses a
          WHERE a.released_at IS NOT NULL LIMIT 1
        `);
        await session.execute(sql`SET LOCAL ROLE malm_controller`);
        await expect(readControllerAnalysisWaiting(session)).resolves.toStrictEqual(1200);
      } finally {
        await session.execute(sql`ROLLBACK`);
      }
    });
  }, 30000);
});
