import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apiErrorResponseSchema, jsonObjectSchema, parseJson, sha256 } from '@malm/contracts';
import { evaluationSchema, inputManifestSchema, inputReferenceSchema } from '@malm/eval-contracts';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { buildServers } from '../../../apps/api/src/server.ts';
import { evaluations } from '../../../apps/api/src/evals/database/tables/evaluations.ts';
import {
  dbUrl,
  openDisposablePostgres,
  runCli,
} from '../../support/disposable-postgres.fixture.ts';
import { startFakeS3 } from '../../support/object-storage.fixture.ts';
import { enrollOrganization } from '../../support/organizations.fixture.ts';
import { unusedBuiltIn } from '../../../apps/api/src/auth/built-in/unused.fixture.ts';

const org = '70000000-0000-4000-8000-000000000001';
const other = '70000000-0000-4000-8000-000000000002';
const bucket = 'setup-inputs';
const principals = new Map([
  ['malm_setup-key', { actor: { kind: 'api-key' as const, id: 'key_setup' }, org_id: org }],
  [
    'malm_setup-other-key',
    { actor: { kind: 'api-key' as const, id: 'key_setup_other' }, org_id: other },
  ],
]);
const config = {
  name: 'Setup sync fixture',
  company: {
    id: 'inventory',
    name: 'Inventory',
    product: { id: 'inventory-mcp', name: 'Inventory MCP' },
  },
  interface: {
    kind: 'mcp-http',
    server_name: 'inventory',
    url: 'https://example.invalid/mcp',
  },
  agents: [
    {
      kind: 'opencode',
      model: 'deepseek/deepseek-flash',
      auth: { kind: 'api-key', key_env: 'MODEL_KEY' },
    },
  ],
  env: { MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' } },
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: [
    {
      id: 'inventory-list',
      prompt: 'List inventory items.',
      requirements: [
        { id: 'output', kind: 'file', path: '/workspace/result', expect: { exists: true } },
      ],
    },
  ],
};

test.skipIf(!dbUrl)(
  'CLI setup persists the definition and seals the exact input for its organization',
  async () => {
    const database = await openDisposablePostgres('setup');
    let storage: Awaited<ReturnType<typeof startFakeS3>> | undefined;
    let servers: Awaited<ReturnType<typeof buildServers>> | undefined;
    let directory: string | undefined;
    try {
      await enrollOrganization(database.admin, org, 'Setup');
      await enrollOrganization(database.admin, other, 'Other');
      const api = await database.connect('malm_api');
      storage = await startFakeS3(bucket);
      servers = await buildServers({
        ...unusedBuiltIn,
        pool: api,
        storage: { store: storage.store, bucket },
        verifyBuiltInApiKey: (key) => {
          const principal = principals.get(key);
          return principal
            ? Promise.resolve(principal)
            : Promise.reject(new Error('Unknown fixture key.'));
        },
      });
      const origin = await servers.publicApi.listen({ host: '127.0.0.1', port: 0 });
      directory = await realpath(await mkdtemp(join(tmpdir(), 'malm-setup-sync-')));
      const project = join(directory, 'project');
      await mkdir(project);
      const input = Buffer.from([0x00, 0x4d, 0x0d, 0x0a, 0xff, 0x80]);
      const descriptor = { path: 'input.bin', bytes: input.length, sha256: sha256(input) };
      await writeFile(join(project, 'eval.json'), JSON.stringify(config));
      await writeFile(join(project, descriptor.path), input);

      const cliEnv = {
        PATH: process.env['PATH'],
        HOME: directory,
        MALM_HOME: directory,
        MALM_API_KEY: 'malm_setup-key',
      };
      const result = await runCli(origin, ['eval', 'setup', '--input', descriptor.path], {
        cwd: project,
        env: cliEnv,
      });
      expect(result.code, result.stdout || result.stderr).toBe(0);
      const output = jsonObjectSchema.parse(parseJson(result.stdout));
      const data = jsonObjectSchema.parse(output['data']);
      const reference = inputReferenceSchema.parse(data['input_reference']);
      const rows = await database.admin.select().from(evaluations);
      const [row] = rows;
      expect.assert(row);
      expect(rows).toHaveLength(1);
      expect(data).toMatchObject({
        status: 'synchronized',
        evaluation_id: row.id,
        organization_id: org,
        revision: 1,
        files: [descriptor],
      });
      expect(row).toMatchObject({
        org_id: org,
        name: config.name,
        revision: 1,
        inputs: reference,
        created_by_kind: 'api-key',
        created_by_id: 'key_setup',
      });
      expect(row.config).toStrictEqual({ ...config, evaluation_id: row.id });
      const manifest = await storage.store.readJson(
        { bucket, key: reference.key },
        inputManifestSchema,
      );
      expect(manifest).toMatchObject({ org_id: org, evaluation_id: row.id, revision: 1 });
      expect(
        manifest.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
      ).toStrictEqual([descriptor]);

      // A stored definition that no longer matches the lock entry refuses the update
      // before any write, even when the cloud revision did not change.
      const tampered = { ...row.config, settings: { ...row.config.settings, concurrency: 2 } };
      await database.admin.execute(
        sql`UPDATE malm.evaluations SET config = ${JSON.stringify(tampered)}::jsonb WHERE id = ${row.id}`,
      );
      const conflicted = await runCli(origin, ['eval', 'setup', '--input', descriptor.path], {
        cwd: project,
        env: cliEnv,
      });
      expect(conflicted.code, conflicted.stdout || conflicted.stderr).not.toBe(0);
      expect(`${conflicted.stdout}${conflicted.stderr}`).toContain('SETUP_CONFLICT');
      await database.admin.execute(
        sql`UPDATE malm.evaluations SET config = ${JSON.stringify(row.config)}::jsonb WHERE id = ${row.id}`,
      );

      const downloadPath = (orgId: string) =>
        `${origin}/v1/orgs/${orgId}/evaluations/${row.id}/inputs/files/0`;
      const owner = await fetch(downloadPath(org), {
        headers: { authorization: 'Bearer malm_setup-key' },
      });
      expect(owner.status).toBe(200);
      expect(owner.headers.get('x-content-sha256')).toBe(descriptor.sha256);
      expect(Buffer.from(await owner.arrayBuffer())).toStrictEqual(input);

      const update = (body: unknown) =>
        fetch(`${origin}/v1/orgs/${org}/evaluations/${row.id}`, {
          method: 'PUT',
          headers: {
            authorization: 'Bearer malm_setup-key',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        });
      const accepted = await update({
        config: { ...config, evaluation_id: row.id },
        expected_revision: 1,
      });
      const acceptedBody: unknown = await accepted.json();
      expect(accepted.status, JSON.stringify(acceptedBody)).toBe(200);
      expect(evaluationSchema.parse(acceptedBody)).toMatchObject({
        id: row.id,
        name: config.name,
        config: { ...config, evaluation_id: row.id },
        revision: 2,
      });

      const refused = await update({
        config: { ...config, evaluation_id: other },
        expected_revision: 2,
      });
      expect(refused.status).toBe(400);
      expect(apiErrorResponseSchema.parse(await refused.json()).error.code).toBe(
        'EVALUATION_CONFIG_INVALID',
      );

      const denied = await fetch(downloadPath(other), {
        headers: { authorization: 'Bearer malm_setup-other-key' },
      });
      expect(denied.status).toBe(404);
      expect(apiErrorResponseSchema.parse(await denied.json()).error.code).toBe('NOT_FOUND');
    } finally {
      try {
        if (servers) {
          try {
            await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
          } finally {
            await servers.telemetry.shutdown();
          }
        }
      } finally {
        await Promise.all([
          storage?.close(),
          database.close(),
          directory && rm(directory, { recursive: true, force: true }),
        ]);
      }
    }
  },
);
