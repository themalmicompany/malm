import { createHash } from 'node:crypto';
import type { OutgoingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import { ApiError, apiErrorResponseSchema } from '@malm/contracts';
import { openDatabase } from '../../../database/connection.ts';
import type { Transaction } from '../../../database/connection.ts';
import type * as AnalysisAdmission from '../../analysis/admission.ts';
import type * as AnalysisArtifacts from '../../analysis/artifacts.ts';
import { createObjectStore } from '@malm/object-storage';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { BrowserSessionState } from '../../../auth/built-in/browser-session.ts';
import { buildServers } from '../../../server.ts';
import { frameContentSecurityPolicy } from './interactive-report.ts';
import { readerHeaders, reportErrorHeaders, reportErrorPage } from './reader-page.ts';
import { unusedBuiltIn } from '../../../auth/built-in/unused.fixture.ts';
import { tenantClient } from '../../../database/tenant-client.fixture.ts';

const mocks = vi.hoisted(() => ({
  checkRuntimeRole: vi.fn(),
  inOrganization: vi.fn(),
  readAnalysis: vi.fn(),
  publicAnalysis: vi.fn(),
  newerAnalysisStatuses: vi.fn(),
  readAnalysisCheckpoint: vi.fn(),
}));

vi.mock('../../../database/client.ts', () => ({
  checkRuntimeRole: mocks.checkRuntimeRole,
  inOrganization: mocks.inOrganization,
}));
vi.mock('../../analysis/admission.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof AnalysisAdmission>()),
  readAnalysis: mocks.readAnalysis,
  publicAnalysis: mocks.publicAnalysis,
  newerAnalysisStatuses: mocks.newerAnalysisStatuses,
}));
vi.mock('../../analysis/artifacts.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof AnalysisArtifacts>()),
  readAnalysisCheckpoint: mocks.readAnalysisCheckpoint,
}));

const org = '01900000-0000-7000-8000-000000000003';
const evaluation = '30000000-0000-4000-8000-000000000002';
const execution = '30000000-0000-4000-8000-000000000003';
const analysis = '30000000-0000-4000-8000-000000000004';
const externalOrg = org;
const userId = 'user_fixture';
const reportsOrigin = 'https://api.example.test';
const bucket = 'fixture-bucket';
const html = '<!doctype html><p>saved analysis report</p>';
const sha256 = createHash('sha256').update(html).digest('hex');
const bytes = Buffer.byteLength(html);
const file = { path: 'report.html', bytes, sha256 };
const manifestSha = 'f'.repeat(64);
const prefix = `orgs/${org}/evaluations/${evaluation}/executions/${execution}/analyses/${analysis}`;
const organization = {
  id: org,
  status: 'active' as const,
};
const analysisUrl = `/v1/orgs/${externalOrg}/evaluations/${evaluation}/executions/${execution}/analyses/${analysis}`;
const browserUrl = `${reportsOrigin}/v1/orgs/${externalOrg}/evaluations/${evaluation}/executions/${execution}/analyses/${analysis}`;
const attachmentHeaders = {
  'content-type': 'application/octet-stream',
  'content-length': String(bytes),
  'x-content-sha256': sha256,
  'content-disposition': 'attachment; filename="analysis-report.html"',
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
};
const errorContentSecurityPolicy = String(reportErrorHeaders['content-security-policy']);
const readerContentSecurityPolicy = String(readerHeaders['content-security-policy']);
const row = {
  id: analysis,
  org_id: org,
  evaluation_id: evaluation,
  execution_id: execution,
  status: 'completed',
  message: null,
  released_at: new Date('2026-01-01T00:00:00.000Z'),
  output: { key: `${prefix}/manifests/${manifestSha}`, bytes: 100, sha256: manifestSha },
  source: { checkpoint: {}, manifest: {} },
};
const current = {
  id: analysis,
  status: 'completed',
  is_source_current: true,
  is_settings_current: true,
};

const pool = openDatabase('postgresql://unused:unused@127.0.0.1:1/unused');
const store = createObjectStore({
  endpoint: 'http://127.0.0.1:9000',
  region: 'fixture',
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
});
const readVerified = vi.spyOn(store, 'readVerified');
const authenticate = vi.fn<(request: Request) => Promise<BrowserSessionState>>();
const member = vi.fn<(orgId: string, userId: string) => Promise<string | null>>();
const signInUrl = (returnTo: string) => {
  const signIn = new URL('https://api.example.test/sign-in');
  signIn.searchParams.set('redirect_url', returnTo);
  return signIn.href;
};
let servers: Awaited<ReturnType<typeof buildServers>>;

const responseHeaders = (response: { headers: OutgoingHttpHeaders }) => ({
  'content-type': response.headers['content-type'],
  'content-length': response.headers['content-length'],
  'x-content-sha256': response.headers['x-content-sha256'],
  'content-disposition': response.headers['content-disposition'],
  'cache-control': response.headers['cache-control'],
  'x-content-type-options': response.headers['x-content-type-options'],
  'content-security-policy': response.headers['content-security-policy'],
});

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
  vi.clearAllMocks();
  authenticate.mockResolvedValue({ status: 'signed-in', user_id: userId });
  member.mockResolvedValue('org:member');
  mocks.readAnalysis.mockResolvedValue(row);
  mocks.publicAnalysis.mockResolvedValue(current);
  mocks.newerAnalysisStatuses.mockResolvedValue([]);
  mocks.readAnalysisCheckpoint.mockResolvedValue({ manifest: { files: [file] }, prefix });
  readVerified.mockResolvedValue(Readable.from(Buffer.from(html)));
});

test('a member downloads the analysis report as an attachment', async () => {
  const response = await servers.publicApi.inject({ method: 'GET', url: analysisUrl });

  expect(response.statusCode).toBe(200);
  expect(responseHeaders(response)).toStrictEqual(attachmentHeaders);
  expect(response.rawPayload).toStrictEqual(Buffer.from(html));
  expect(member).toHaveBeenCalledWith(externalOrg, userId);
  expect(mocks.readAnalysis).toHaveBeenLastCalledWith(tenantClient(), org, analysis);
  expect(mocks.readAnalysisCheckpoint).toHaveBeenLastCalledWith(
    store,
    bucket,
    row,
    expect.any(AbortSignal),
  );
  expect(readVerified).toHaveBeenLastCalledWith(
    { bucket, key: `${prefix}/objects/${sha256}`, ...file },
    expect.any(AbortSignal),
  );
});

test('a browser navigation renders the analysis reader with its state labels', async () => {
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: analysisUrl,
    headers: { accept: 'text/html' },
  });

  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(response.headers['content-disposition']).toBeUndefined();
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.headers['x-content-type-options']).toBe('nosniff');
  expect(response.headers['x-robots-tag']).toBe('noindex');
  expect(response.headers['referrer-policy']).toBe('no-referrer');
  expect(response.headers['content-security-policy']).toBe(readerContentSecurityPolicy);
  expect(String(response.headers['content-security-policy'])).toContain("script-src 'none'");
  expect(response.payload).toContain('<title>Evaluation analysis</title>');
  expect(response.payload).toContain(analysis);
  expect(response.payload).toContain('Current');
  expect(response.payload).toContain('Download analysis report');
  expect(response.payload).toContain('sandbox="allow-scripts allow-modals"');
  expect(response.payload).toContain('src="?view=frame"');
  expect(response.payload).toContain('href="?download=1"');
  expect(response.payload).not.toContain('<script');
  expect(response.payload).not.toContain('<p>saved analysis report</p>');
  expect(readVerified).not.toHaveBeenCalled();
});

test('stale, failed replacement and partial states are labelled from stored state', async () => {
  mocks.readAnalysis.mockResolvedValue({
    ...row,
    source: {
      kind: 'ready',
      selection: { selected: 2, total: 3 },
    },
  });
  mocks.publicAnalysis.mockResolvedValue({
    ...current,
    is_source_current: false,
    is_settings_current: false,
  });
  mocks.newerAnalysisStatuses.mockResolvedValue(['error']);

  const response = await servers.publicApi.inject({
    method: 'GET',
    url: analysisUrl,
    headers: { accept: 'text/html' },
  });

  expect(response.statusCode).toBe(200);
  expect(response.payload).toContain('Stale: the source evidence changed since this analysis');
  expect(response.payload).toContain('Stale: the analyst settings changed since this analysis');
  expect(response.payload).toContain(
    'A newer analysis attempt error; this is the last successful result',
  );
  expect(response.payload).toContain('Partial: 2 of 3 trials were ready');
});

test('a newer completed analysis is named as such', async () => {
  mocks.newerAnalysisStatuses.mockResolvedValue(['completed']);

  const response = await servers.publicApi.inject({
    method: 'GET',
    url: analysisUrl,
    headers: { accept: 'text/html' },
  });

  expect(response.statusCode).toBe(200);
  expect(response.payload).toContain('A newer analysis exists');
  expect(response.payload).not.toContain('last successful result');
});

test('the frame response serves the stored analysis report with the sandbox content policy', async () => {
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `${analysisUrl}?view=frame`,
    headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe' },
  });

  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(response.headers['content-length']).toBe(String(bytes));
  expect(response.headers['x-content-sha256']).toBe(sha256);
  expect(response.headers['content-disposition']).toBeUndefined();
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.headers['x-content-type-options']).toBe('nosniff');
  expect(response.headers['x-robots-tag']).toBe('noindex');
  expect(response.headers['referrer-policy']).toBe('no-referrer');
  expect(response.headers['content-security-policy']).toBe(frameContentSecurityPolicy);
  expect(response.rawPayload).toStrictEqual(Buffer.from(html));
});

test('download wins over an HTML Accept and keeps the analysis attachment', async () => {
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `${analysisUrl}?download=1`,
    headers: { accept: 'text/html' },
  });

  expect(response.statusCode).toBe(200);
  expect(responseHeaders(response)).toStrictEqual(attachmentHeaders);
  expect(response.rawPayload).toStrictEqual(Buffer.from(html));
});

test('a non-HTML Accept keeps the analysis attachment response', async () => {
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: analysisUrl,
    headers: { accept: 'application/json' },
  });

  expect(response.statusCode).toBe(200);
  expect(responseHeaders(response)).toStrictEqual(attachmentHeaders);
});

test('a visitor without a session is redirected to sign in with the analysis link', async () => {
  authenticate.mockResolvedValue({ status: 'signed-out', reason: 'session-cookie-missing' });
  const response = await servers.publicApi.inject({ method: 'GET', url: analysisUrl });

  expect(response.statusCode).toBe(302);
  const location = new URL(String(response.headers['location']));
  expect(location.origin).toBe('https://api.example.test');
  expect(location.searchParams.get('redirect_url')).toBe(browserUrl);
  expect(mocks.inOrganization).not.toHaveBeenCalled();
});

test('an analysis row for another execution or evaluation is denied', async () => {
  mocks.readAnalysis.mockResolvedValue({
    ...row,
    execution_id: '30000000-0000-4000-8000-000000000009',
  });
  const foreignExecution = await servers.publicApi.inject({ method: 'GET', url: analysisUrl });
  expect(foreignExecution.statusCode).toBe(404);

  mocks.readAnalysis.mockResolvedValue({
    ...row,
    evaluation_id: '30000000-0000-4000-8000-000000000010',
  });
  const foreignEvaluation = await servers.publicApi.inject({ method: 'GET', url: analysisUrl });
  expect(foreignEvaluation.statusCode).toBe(404);
  expect(mocks.readAnalysisCheckpoint).not.toHaveBeenCalled();
});

test('unknown analysis, foreign organization and missing output are the same browser denial', async () => {
  const denied = async () => {
    const response = await servers.publicApi.inject({
      method: 'GET',
      url: analysisUrl,
      headers: { accept: 'text/html' },
    });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(response.headers['content-security-policy']).toBe(errorContentSecurityPolicy);
    expect(response.payload).toBe(reportErrorPage(404));
    return response.payload;
  };
  const bodies: string[] = [];

  mocks.readAnalysis.mockRejectedValue(new ApiError(404, 'NOT_FOUND', 'Analysis not found.'));
  bodies.push(await denied());

  mocks.readAnalysis.mockResolvedValue(row);
  member.mockResolvedValue(null);
  bodies.push(await denied());

  mocks.inOrganization.mockClear();
  const foreign = await servers.publicApi.inject({
    method: 'GET',
    url: analysisUrl.replace(externalOrg, 'org_other'),
    headers: { accept: 'text/html' },
  });
  expect(foreign.statusCode).toBe(404);
  expect(mocks.inOrganization).not.toHaveBeenCalled();

  member.mockResolvedValue('org:member');
  mocks.readAnalysis.mockResolvedValue({ ...row, output: null });
  bodies.push(await denied());

  mocks.readAnalysis.mockResolvedValue(row);
  mocks.readAnalysisCheckpoint.mockResolvedValue({ manifest: { files: [] }, prefix });
  bodies.push(await denied());

  expect(new Set(bodies).size).toBe(1);
  expect(readVerified).not.toHaveBeenCalled();
});

test('an unknown analysis is a uniform JSON denial without report bytes', async () => {
  mocks.readAnalysis.mockRejectedValue(new ApiError(404, 'NOT_FOUND', 'Analysis not found.'));
  const response = await servers.publicApi.inject({ method: 'GET', url: analysisUrl });

  expect(response.statusCode).toBe(404);
  expect(apiErrorResponseSchema.parse(response.json()).error.code).toBe('NOT_FOUND');
  expect(mocks.readAnalysisCheckpoint).not.toHaveBeenCalled();
});

test('an identity outage is an HTML 503 page and never analysis bytes', async () => {
  authenticate.mockRejectedValue(
    new ApiError(503, 'ORG_IDENTITY_UNAVAILABLE', 'Identity verification is unavailable.'),
  );
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: analysisUrl,
    headers: { accept: 'text/html' },
  });

  expect(response.statusCode).toBe(503);
  expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(response.headers['content-security-policy']).toBe(errorContentSecurityPolicy);
  expect(response.payload).toContain('Report temporarily unavailable');
  expect(response.payload).not.toContain('<p>saved analysis report</p>');
});

test.each([undefined, 'document'])(
  'an analysis frame request with destination %s gets the reader shell',
  async (fetchDest) => {
    const response = await servers.publicApi.inject({
      method: 'GET',
      url: `${analysisUrl}?view=frame`,
      headers: fetchDest ? { 'sec-fetch-dest': fetchDest } : {},
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-security-policy']).toBe(readerContentSecurityPolicy);
    expect(response.payload).toContain('src="?view=frame"');
    expect(readVerified).not.toHaveBeenCalled();
  },
);
