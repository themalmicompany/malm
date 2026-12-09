import { createHash } from 'node:crypto';
import type { OutgoingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import { ApiError } from '@malm/contracts';
import { openDatabase } from '../../../database/connection.ts';
import type { Transaction } from '../../../database/connection.ts';
import { createObjectStore } from '@malm/object-storage';
import { afterAll, beforeAll, beforeEach, vi, type Mock } from 'vitest';
import type { BrowserSessionState } from '../../../auth/built-in/browser-session.ts';
import { buildServers } from '../../../server.ts';
import { readerHeaders, reportErrorHeaders } from './reader-page.ts';
import { unusedBuiltIn } from '../../../auth/built-in/unused.fixture.ts';
import { tenantClient } from '../../../database/tenant-client.fixture.ts';

/** The hoisted module mocks each browser report test file registers with `vi.mock`. */
export type BrowserReportMocks = Record<
  | 'checkRuntimeRole'
  | 'inOrganization'
  | 'readControllerExecutionResultRow'
  | 'readExecutionEvaluationId',
  Mock
>;

export const org = '01900000-0000-7000-8000-000000000001';
export const evaluation = '20000000-0000-4000-8000-000000000002';
export const execution = '20000000-0000-4000-8000-000000000003';
export const requestId = '20000000-0000-4000-8000-000000000004';
const externalOrg = org;
export const userId = 'user_fixture';
export const reportsOrigin = 'https://api.example.test';
export const bucket = 'fixture-bucket';
export const html = '<!doctype html><p>interactive report</p>';
export const sha256 = createHash('sha256').update(html).digest('hex');
export const bytes = Buffer.byteLength(html);
export const file = { path: 'interactive-report.html', bytes, sha256 };
export const revision = 'b'.repeat(64);
export const prefix = `orgs/${org}/evaluations/${evaluation}/executions/${execution}`;
const organization = {
  id: org,
  status: 'active' as const,
};
export const reportUrl = `/v1/orgs/${externalOrg}/evaluations/${evaluation}/executions/${execution}/reports/${revision}`;
export const browserUrl = `${reportsOrigin}/v1/orgs/${externalOrg}/evaluations/${evaluation}/executions/${execution}/reports/${revision}`;
export const attachmentHeaders = {
  'content-type': 'application/octet-stream',
  'content-length': String(bytes),
  'x-content-sha256': sha256,
  'content-disposition': 'attachment; filename="report.html"',
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
};
export const errorContentSecurityPolicy = String(reportErrorHeaders['content-security-policy']);
export const readerContentSecurityPolicy = String(readerHeaders['content-security-policy']);
export const reportRow = {
  scope: { org_id: org, evaluation_id: evaluation, execution_id: execution, request_id: requestId },
  ref: { key: 'fixture', bytes: 128, sha256: revision },
  prefix,
};

export const pool = openDatabase('postgresql://unused:unused@127.0.0.1:1/unused');
export const store = createObjectStore({
  endpoint: 'http://127.0.0.1:9000',
  region: 'fixture',
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
});
export const readJson = vi.spyOn(store, 'readJson');
export const readVerified = vi.spyOn(store, 'readVerified');
export const authenticate = vi.fn<(request: Request) => Promise<BrowserSessionState>>();
export const member = vi.fn<(orgId: string, userId: string) => Promise<string | null>>();
export const signInUrl = vi.fn((returnTo: string) => {
  const signIn = new URL('https://api.example.test/sign-in');
  signIn.searchParams.set('redirect_url', returnTo);
  return signIn.href;
});

export const responseHeaders = (response: { headers: OutgoingHttpHeaders }) => ({
  'content-type': response.headers['content-type'],
  'content-length': response.headers['content-length'],
  'x-content-sha256': response.headers['x-content-sha256'],
  'content-disposition': response.headers['content-disposition'],
  'cache-control': response.headers['cache-control'],
  'x-content-type-options': response.headers['x-content-type-options'],
  'content-security-policy': response.headers['content-security-policy'],
});

export const signInLocation = (response: { headers: OutgoingHttpHeaders }) => {
  const location = new URL(String(response.headers['location']));
  return {
    origin: location.origin,
    pathname: location.pathname,
    redirect_url: location.searchParams.get('redirect_url'),
  };
};
// A live binding: test files read the servers built in `beforeAll`.
export let servers: Awaited<ReturnType<typeof buildServers>>;

export const useBrowserReportServers = (mocks: BrowserReportMocks) => {
  beforeAll(async () => {
    mocks.checkRuntimeRole.mockResolvedValue(undefined);
    mocks.inOrganization.mockImplementation(
      (
        _pool: unknown,
        _principal: unknown,
        work: (client: Transaction, tenant: typeof organization) => Promise<unknown>,
      ) => work(tenantClient(), organization),
    );
    const session = { authenticate, member, signInUrl };
    servers = await buildServers({
      ...unusedBuiltIn,
      pool,
      verifyBuiltInApiKey: (secret) =>
        secret === 'malm_fixture-key'
          ? Promise.resolve({
              actor: { kind: 'api-key', id: 'fixture-key' },
              org_id: externalOrg,
            })
          : Promise.reject(new ApiError(401, 'ORG_API_KEY_INVALID', 'Invalid test credential.')),
      storage: { store, bucket },
      browserReport: {
        authenticate: async (request) => ({ session, state: await authenticate(request) }),
        canLinkToOrganization: () => Promise.resolve(true),
        reportsOrigin,
      },
    });
  });

  afterAll(async () => {
    await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
    await servers.telemetry.shutdown();
    await pool.$client.end();
  });

  beforeEach(() => {
    mocks.readExecutionEvaluationId.mockResolvedValue(evaluation);
    vi.clearAllMocks();
    authenticate.mockResolvedValue({ status: 'signed-in', user_id: userId });
    member.mockResolvedValue('org:member');
    mocks.readControllerExecutionResultRow.mockResolvedValue(reportRow);
    readJson.mockResolvedValue(file);
    readVerified.mockResolvedValue(Readable.from(Buffer.from(html)));
  });
};
