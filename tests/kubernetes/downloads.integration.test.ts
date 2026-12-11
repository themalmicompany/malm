import { expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import { createObjectStore } from '@malm/object-storage';
import { canonicalJson, toJsonValue, ApiError } from '@malm/contracts';
import { resultCaptureManifestSchema } from '@malm/eval-contracts';
import { buildServers } from '../../apps/api/src/server.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';
import {
  createPackagedCli,
  createReadRequest,
  nativeFixture,
  readDownloadRehearsal,
  resumedPort,
  savedFixture,
  throughputFixture,
  type ApiKeyIdentity,
  type RehearsalState,
} from './downloads.session.ts';
import { verifyParentDownload } from './downloads.parent.ts';
import { verifyTrialDownload } from './downloads.trial.ts';

const inputPath = process.env['MALM_KUBERNETES_DOWNLOAD_INPUT'];
test.skipIf(!inputPath)(
  'live API and packaged CLI read acknowledged trial evidence after storage restart',
  async () => {
    expect.assert(inputPath);
    const input = await readDownloadRehearsal(inputPath);
    const key = 'malm_' + randomUUID();
    const identity: ApiKeyIdentity = {
      id: 'fixture-key',
      subject: input.manifest.org_id,
      revoked: false,
      expired: false,
      expiration: null,
    };
    const identities = new Map<string, ApiKeyIdentity>([[key, identity]]);
    const pool = openDatabase(input.database_url);
    const store = createObjectStore({
      endpoint: input.endpoint,
      region: input.region,
      accessKeyId: input.access_key,
      secretAccessKey: input.secret_key,
    });
    let servers: Awaited<ReturnType<typeof buildServers>> | undefined;
    try {
      servers = await buildServers({
        ...unusedBuiltIn,
        pool,
        verifyBuiltInApiKey: (secret) => {
          const current = identities.get(secret);
          return current
            ? Promise.resolve({
                actor: { kind: 'api-key', id: current.id },
                org_id: current.subject,
              })
            : Promise.reject(
                new ApiError(401, 'ORG_API_KEY_INVALID', 'Invalid organization API key.'),
              );
        },
        storage: { store, bucket: input.bucket },
      });
      const port = await resumedPort(input);
      const origin = await servers.publicApi.listen({ host: '127.0.0.1', port });
      const manifest = input.manifest,
        hash = canonicalJson(toJsonValue(manifest)).hash;
      const root = `/v1/orgs/${manifest.org_id}/executions/${manifest.execution_id}`;
      const state: RehearsalState = {
        readRateLimitWaits: 0,
        cliHome: input.output,
        cliCredential: key,
      };
      const request = createReadRequest({ origin, key }, state);
      expect((await request(root, null)).status).toBe(401);
      expect((await request(root, 'invalid')).status).toBe(401);
      expect((await request(root.replace(manifest.org_id, randomUUID()))).status).toBe(404);
      const response = await request(root + '/checkpoint');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(
        canonicalJson(toJsonValue(resultCaptureManifestSchema.parse(await response.json()))).hash,
      ).toBe(hash);
      const cli = createPackagedCli(origin, input, state);
      const ids = ['--evaluation', manifest.evaluation_id, '--execution', manifest.execution_id];
      const session = { input, origin, key, root, hash, ids, state, request, cli };
      if (manifest.protocol === 'controller_execution_checkpoint_v1') {
        await verifyParentDownload(session, manifest);
        return;
      }
      await verifyTrialDownload({ ...session, store, identities, identity }, manifest);
    } finally {
      if (servers) {
        await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
      }
      store.close();
      await pool.$client.end();
    }
  },
  throughputFixture ? 7200000 : nativeFixture || savedFixture ? 900000 : 240000,
);
