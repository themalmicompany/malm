import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { canonicalJson, toJsonValue, type Organization } from '@malm/contracts';
import {
  hostedEvalConfigSchema,
  publicationStateSchema,
  publishDefinitionSchema,
} from '@malm/eval-contracts';
import { createPublicReportReader } from '../../../apps/api/src/evals/publication/reader.ts';
import { admitPublication } from '../../../apps/api/src/evals/publication/service.ts';
import { createObjectStore } from '@malm/object-storage';
import { openDatabase, type Database } from '../../../apps/api/src/database/connection.ts';
import { config as fixtureConfig } from '../../../apps/evals/src/execution/rerun.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  type SuiteDatabase,
} from '../../support/disposable-postgres.fixture.ts';

/**
 * The next tables only exist in `migrations-next/`, so this suite applies the
 * fresh baseline to an empty database instead of the legacy migrations.
 */
let url = '';
let suiteDatabase: SuiteDatabase | undefined;
const baselinePath = fileURLToPath(
  new URL('../../../apps/api/migrations-next/0000_baseline.sql', import.meta.url),
);
const publicLookupPath = fileURLToPath(
  new URL('../../../apps/api/migrations-next/0001_public_publications.sql', import.meta.url),
);
const bucket = 'publication-admission-test';
const keyId = 'fixture-key';
/** `pointer()` reads only PostgreSQL; the store satisfies the reader's constructor. */
const store = createObjectStore({
  endpoint: 'http://127.0.0.1:1',
  region: 'test',
  accessKeyId: 'test',
  secretAccessKey: 'test',
});

describe.skipIf(!dbUrl)('publication admission and the public read path', () => {
  let admin: Database;
  let api: Database;
  const pools: Database[] = [];
  let orgId: string;
  let organization: Organization;

  beforeAll(async () => {
    suiteDatabase = await createSuiteDatabase('next-publication');
    url = suiteDatabase.url;
    admin = openDatabase(url);
    pools.push(admin);
    const existing = await admin.$client.query("SELECT to_regnamespace('malm') AS schema");
    expect(existing.rows).toStrictEqual([{ schema: null }]);
    await admin.$client.query(await readFile(baselinePath, 'utf8'));
    await admin.$client.query(await readFile(publicLookupPath, 'utf8'));

    orgId = randomUUID();
    organization = {
      id: orgId,
      status: 'active',
    };
    await admin.execute(
      sql`INSERT INTO auth.organization (id, name, slug, created_at)
          VALUES (${orgId}::uuid, 'Admission', ${`admission-${orgId.replaceAll('-', '')}`}, now())`,
    );
    await admin.execute(sql`INSERT INTO malm.organizations (id) VALUES (${orgId}::uuid)`);

    const password = 'publication-admission-test';
    await admin.execute(sql`ALTER ROLE malm_api LOGIN PASSWORD ${sql.raw(`'${password}'`)}`);
    const connection = new URL(url);
    connection.username = 'malm_api';
    connection.password = password;
    api = openDatabase(connection.toString());
    pools.push(api);
  });

  afterAll(async () => {
    store.close();
    await Promise.allSettled(pools.map((pool) => pool.$client.end()));
    await suiteDatabase?.drop();
  });

  const seedEvaluation = async () => {
    const evaluationId = randomUUID();
    const config = hostedEvalConfigSchema.parse({ ...fixtureConfig, evaluation_id: evaluationId });
    await admin.execute(
      sql`INSERT INTO malm.evaluations (id, org_id, config, revision, created_by_kind, created_by_id)
          VALUES (${evaluationId}::uuid, ${orgId}::uuid, ${JSON.stringify(config)}::jsonb, 1, 'api-key', ${keyId})`,
    );
    return { evaluationId, config };
  };

  const approvalFor = (config: ReturnType<typeof hostedEvalConfigSchema.parse>, slug: string) =>
    publishDefinitionSchema.parse({
      request_id: randomUUID(),
      expected_publication_request_id: null,
      public_slug: slug,
      source_sha256: canonicalJson(toJsonValue(config)).hash,
      approved_content_sha256: 'b'.repeat(64),
      is_reviewed: true,
      revision: 1,
      projection: {
        schema_version: 1,
        title: 'Shared slug',
        summary: 'Two definitions.',
        scenarios: [],
      },
    });

  /** Admit as the API does: one tenant transaction with `malm.org_id` in scope. */
  const admit = (
    evaluationId: string,
    approval: ReturnType<typeof publishDefinitionSchema.parse>,
  ) =>
    api.transaction(async (client) => {
      await client.execute(sql`SELECT set_config('malm.org_id', ${orgId}, true)`);
      return admitPublication(
        client,
        organization,
        { kind: 'api-key', id: keyId },
        {
          definition: true,
          p: { id: evaluationId, evaluationId },
          approval,
        },
      );
    });

  test('a slug another publication already holds is refused with 409 PUBLICATION_SLUG_IMMUTABLE', async () => {
    const first = await seedEvaluation();
    const second = await seedEvaluation();
    const slug = `shared-${randomUUID().slice(0, 8)}`;
    await admit(first.evaluationId, approvalFor(first.config, slug));

    await expect(
      admit(second.evaluationId, approvalFor(second.config, slug)),
    ).rejects.toMatchObject({
      status: 409,
      code: 'PUBLICATION_SLUG_IMMUTABLE',
    });
  });

  test('a withdrawn publication is not returned by the public read path', async () => {
    const { evaluationId } = await seedEvaluation();
    const slug = `withdrawn-${randomUUID().slice(0, 8)}`;
    const approved = {
      key: `publications/definition/${slug}/${'c'.repeat(64)}/manifest.json`,
      bytes: 2,
      sha256: 'c'.repeat(64),
    };
    const state = publicationStateSchema.parse({
      request_id: randomUUID(),
      phase: 'published',
      approval: approvalFor(
        hostedEvalConfigSchema.parse({ ...fixtureConfig, evaluation_id: evaluationId }),
        slug,
      ),
      approved,
      source: null,
      published_by: { kind: 'api-key', id: keyId },
      requested_at: new Date().toISOString(),
      published_at: new Date().toISOString(),
    });
    await admin.execute(
      sql`INSERT INTO malm.publications (org_id, subject_kind, subject_id, visibility, slug, state,
            published_by_kind, published_by_id, published_at)
          VALUES (${orgId}::uuid, 'evaluation', ${evaluationId}::uuid, 'public', ${slug},
            ${JSON.stringify(state)}::jsonb, 'api-key', ${keyId}, now())`,
    );

    const reader = createPublicReportReader(api, store, bucket);
    await expect(reader.pointer('definition', slug)).resolves.toStrictEqual({ slug, approved });

    await admin.execute(
      sql`UPDATE malm.publications SET withdrawn_at = now() WHERE slug = ${slug}`,
    );
    await expect(reader.pointer('definition', slug)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
  });
});
