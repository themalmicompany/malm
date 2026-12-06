import { createHash } from 'node:crypto';
import type { OutgoingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import { ApiError, apiErrorResponseSchema } from '@malm/contracts';
import { openDatabase } from '../../../database/connection.ts';
import type { Transaction } from '../../../database/connection.ts';
import type * as ControllerExecutionService from '../controller-execution.ts';
import { createObjectStore } from '@malm/object-storage';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { BrowserSessionState } from '../../../auth/built-in/browser-session.ts';
import { buildServers } from '../../../server.ts';
import { browserAnalysisUrl } from './browser-report.ts';
import { frameContentSecurityPolicy } from './interactive-report.ts';
import { readerHeaders, reportErrorHeaders, reportErrorPage } from './reader-page.ts';
import { unusedBuiltIn } from '../../../auth/built-in/unused.fixture.ts';
import { tenantClient } from '../../../database/tenant-client.fixture.ts';

const mocks = vi.hoisted(() => ({
  checkRuntimeRole: vi.fn(),
  inOrganization: vi.fn(),
  readControllerExecutionResultRow: vi.fn(),
  readExecutionEvaluationId: vi.fn(),
}));

vi.mock('../../../database/client.ts', () => ({
  checkRuntimeRole: mocks.checkRuntimeRole,
  inOrganization: mocks.inOrganization,
}));
vi.mock('../../executions/records.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  readExecutionEvaluationId: mocks.readExecutionEvaluationId,
}));
vi.mock('../controller-execution.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ControllerExecutionService>()),
  readControllerExecutionResultRow: mocks.readControllerExecutionResultRow,
}));

const org = '01900000-0000-7000-8000-000000000001';
const evaluation = '20000000-0000-4000-8000-000000000002';
const execution = '20000000-0000-4000-8000-000000000003';
const requestId = '20000000-0000-4000-8000-000000000004';
const externalOrg = org;
const userId = 'user_fixture';
const reportsOrigin = 'https://api.example.test';
const bucket = 'fixture-bucket';
const html = '<!doctype html><p>interactive report</p>';
const sha256 = createHash('sha256').update(html).digest('hex');
const bytes = Buffer.byteLength(html);
const file = { path: 'interactive-report.html', bytes, sha256 };
const revision = 'b'.repeat(64);
const prefix = `orgs/${org}/evaluations/${evaluation}/executions/${execution}`;
const organization = {
  id: org,
  status: 'active' as const,
};
const reportUrl = `/v1/orgs/${externalOrg}/evaluations/${evaluation}/executions/${execution}/reports/${revision}`;
const browserUrl = `${reportsOrigin}/v1/orgs/${externalOrg}/evaluations/${evaluation}/executions/${execution}/reports/${revision}`;
const attachmentHeaders = {
  'content-type': 'application/octet-stream',
  'content-length': String(bytes),
  'x-content-sha256': sha256,
  'content-disposition': 'attachment; filename="report.html"',
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
};
const errorContentSecurityPolicy = String(reportErrorHeaders['content-security-policy']);
const readerContentSecurityPolicy = String(readerHeaders['content-security-policy']);
const reportRow = {
  scope: { org_id: org, evaluation_id: evaluation, execution_id: execution, request_id: requestId },
  ref: { key: 'fixture', bytes: 128, sha256: revision },
  prefix,
};

const pool = openDatabase('postgresql://unused:unused@127.0.0.1:1/unused');
const store = createObjectStore({
  endpoint: 'http://127.0.0.1:9000',
  region: 'fixture',
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
});
const readJson = vi.spyOn(store, 'readJson');
const readVerified = vi.spyOn(store, 'readVerified');
const authenticate = vi.fn<(request: Request) => Promise<BrowserSessionState>>();
const member = vi.fn<(orgId: string, userId: string) => Promise<string | null>>();
const signInUrl = vi.fn((returnTo: string) => {
  const signIn = new URL('https://api.example.test/sign-in');
  signIn.searchParams.set('redirect_url', returnTo);
  return signIn.href;
});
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

const signInLocation = (response: { headers: OutgoingHttpHeaders }) => {
  const location = new URL(String(response.headers['location']));
  return {
    origin: location.origin,
    pathname: location.pathname,
    redirect_url: location.searchParams.get('redirect_url'),
  };
};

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

test('a member of the owning organization downloads the report revision as an attachment', async () => {
  const response = await servers.publicApi.inject({ method: 'GET', url: reportUrl });

  expect(response.statusCode).toBe(200);
  expect(responseHeaders(response)).toStrictEqual(attachmentHeaders);
  expect(response.rawPayload).toStrictEqual(Buffer.from(html));
  expect(member).toHaveBeenCalledWith(externalOrg, userId);
  expect(mocks.readControllerExecutionResultRow).toHaveBeenLastCalledWith(
    tenantClient(),
    org,
    evaluation,
    execution,
    revision,
  );
  expect(readJson).toHaveBeenLastCalledWith(
    {
      bucket,
      key: `${prefix}/controller-results/${requestId}/${revision}/interactive.json`,
    },
    expect.anything(),
    4096,
    expect.any(AbortSignal),
  );
  expect(readVerified).toHaveBeenLastCalledWith(
    { bucket, key: `${prefix}/objects/${sha256}`, ...file },
    expect.any(AbortSignal),
  );
});

test('the session request carries only the public report link and visitor headers', async () => {
  await servers.publicApi.inject({
    method: 'GET',
    url: `${reportUrl}?ref=mail`,
    headers: {
      cookie: 'better-auth.session_token=fixture',
      origin: reportsOrigin,
      referer: `${reportsOrigin}/v1/orgs/${externalOrg}`,
      'user-agent': 'fixture-browser',
      accept: 'text/html',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      host: 'api.malmhq.com',
      'x-forwarded-host': 'api.malmhq.com',
      authorization: `Bearer ${revision}`,
    },
  });

  const [sessionRequest] = authenticate.mock.calls[0] ?? [];
  expect(sessionRequest?.url).toBe(`${browserUrl}?ref=mail`);
  expect(sessionRequest ? Object.fromEntries(sessionRequest.headers) : {}).toStrictEqual({
    cookie: 'better-auth.session_token=fixture',
    origin: reportsOrigin,
    referer: `${reportsOrigin}/v1/orgs/${externalOrg}`,
    'user-agent': 'fixture-browser',
    accept: 'text/html',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
  });
});

test('a visitor without a session is redirected to sign in with the report link', async () => {
  authenticate.mockResolvedValue({ status: 'signed-out', reason: 'session-cookie-missing' });
  const response = await servers.publicApi.inject({ method: 'GET', url: reportUrl });

  expect(response.statusCode).toBe(302);
  expect(signInLocation(response)).toStrictEqual({
    origin: 'https://api.example.test',
    pathname: '/sign-in',
    redirect_url: browserUrl,
  });
  expect(response.headers['cache-control']).toBe('no-store');
  expect(signInUrl).toHaveBeenCalledWith(browserUrl);
  expect(mocks.inOrganization).not.toHaveBeenCalled();
});

test('a present but rejected session is denied without redirect or report data', async () => {
  authenticate.mockResolvedValue({
    status: 'signed-out',
    reason: 'token-invalid-authorized-parties',
  });
  const response = await servers.publicApi.inject({ method: 'GET', url: reportUrl });

  expect(response.statusCode).toBe(404);
  expect(response.headers['location']).toBeUndefined();
  expect(mocks.inOrganization).not.toHaveBeenCalled();
});

test('an unknown signing key is a denial, not an outage', async () => {
  authenticate.mockResolvedValue({ status: 'signed-out', reason: 'jwk-kid-mismatch' });
  const response = await servers.publicApi.inject({ method: 'GET', url: reportUrl });

  expect(response.statusCode).toBe(404);
  expect(mocks.inOrganization).not.toHaveBeenCalled();
});

test('every JSON denial returns one uniform status, headers and body', async () => {
  const denied = async () => {
    const response = await servers.publicApi.inject({ method: 'GET', url: reportUrl });
    expect(response.statusCode).toBe(404);
    const { request_id: responseRequestId, ...error } = apiErrorResponseSchema.parse(
      response.json(),
    ).error;
    expect(responseRequestId).toStrictEqual(expect.any(String));
    const headers: OutgoingHttpHeaders = { ...response.headers };
    delete headers['date'];
    delete headers['request-id'];
    delete headers['x-request-id'];
    return { statusCode: response.statusCode, headers, error };
  };
  const bodies = [];

  authenticate.mockResolvedValue({
    status: 'signed-out',
    reason: 'token-invalid-authorized-parties',
  });
  bodies.push(await denied());

  authenticate.mockResolvedValue({ status: 'signed-in', user_id: userId });
  member.mockResolvedValue(null);
  bodies.push(await denied());

  mocks.readControllerExecutionResultRow.mockRejectedValue(
    new ApiError(403, 'ORG_NOT_ENROLLED', 'Organization is not enrolled.'),
  );
  member.mockResolvedValue('org:member');
  bodies.push(await denied());

  mocks.readControllerExecutionResultRow.mockResolvedValue(null);
  bodies.push(await denied());

  mocks.readControllerExecutionResultRow.mockResolvedValue(reportRow);
  readJson.mockResolvedValue(null);
  bodies.push(await denied());

  mocks.readControllerExecutionResultRow.mockRejectedValue(
    new ApiError(409, 'TRIAL_CHECKPOINT_UNAVAILABLE', 'Parent results are not acknowledged yet.'),
  );
  bodies.push(await denied());

  const [first, ...rest] = bodies;
  expect.assert(first);
  expect(rest).toStrictEqual(rest.map(() => first));
  expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
  expect(bodies.map((body) => body.error)).toStrictEqual(
    Array.from({ length: 6 }, () => ({
      code: 'NOT_FOUND',
      message: 'Resource not found.',
      retryable: false,
      hint: 'Check the resource ID within the selected organization.',
    })),
  );
  expect(readVerified).not.toHaveBeenCalled();
});

test('a foreign organization cannot reach the report', async () => {
  member.mockResolvedValue(null);
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: reportUrl.replace(externalOrg, 'org_other'),
  });

  expect(response.statusCode).toBe(404);
  expect(member).toHaveBeenCalledWith('org_other', userId);
  expect(mocks.inOrganization).not.toHaveBeenCalled();
  expect(readJson).not.toHaveBeenCalled();
});

test('a built-in 32-character organization id is accepted for the same membership check', async () => {
  const builtInOrg = 'a'.repeat(32);
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: reportUrl.replace(externalOrg, builtInOrg),
  });

  expect(response.statusCode).toBe(200);
  expect(member).toHaveBeenCalledWith(builtInOrg, userId);
  expect(mocks.inOrganization).toHaveBeenCalledOnce();
});

test('malformed identifiers are denied without report I/O', async () => {
  const trailing = await servers.publicApi.inject({
    method: 'GET',
    url: reportUrl.replace(revision, 'not-a-sha256'),
  });

  expect(trailing.statusCode).toBe(404);
  expect(mocks.inOrganization).not.toHaveBeenCalled();
  expect(readJson).not.toHaveBeenCalled();
});

test('an identity outage is unavailable and never falls open', async () => {
  authenticate.mockRejectedValue(
    new ApiError(503, 'ORG_IDENTITY_UNAVAILABLE', 'Identity verification is unavailable.'),
  );
  const signedOut = await servers.publicApi.inject({ method: 'GET', url: reportUrl });

  authenticate.mockResolvedValue({ status: 'signed-in', user_id: userId });
  member.mockRejectedValue(
    new ApiError(503, 'ORG_IDENTITY_UNAVAILABLE', 'Identity verification is unavailable.'),
  );
  const membership = await servers.publicApi.inject({ method: 'GET', url: reportUrl });

  expect([signedOut.statusCode, membership.statusCode]).toStrictEqual([503, 503]);
  expect([
    apiErrorResponseSchema.parse(signedOut.json()).error.code,
    apiErrorResponseSchema.parse(membership.json()).error.code,
  ]).toStrictEqual(['ORG_IDENTITY_UNAVAILABLE', 'ORG_IDENTITY_UNAVAILABLE']);
  expect(mocks.inOrganization).not.toHaveBeenCalled();
  expect(readJson).not.toHaveBeenCalled();
});

test('the existing API-key interactive report download is unchanged', async () => {
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `/v1/orgs/${org}/executions/${execution}/report/files/interactive-report.html?baseline=${revision}`,
    headers: { authorization: 'Bearer malm_fixture-key' },
  });

  expect(response.statusCode).toBe(200);
  expect(responseHeaders(response)).toStrictEqual(attachmentHeaders);
  expect(response.rawPayload).toStrictEqual(Buffer.from(html));
});

test('a browser navigation renders the reader page and never the report bytes', async () => {
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: reportUrl,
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
  expect(response.payload).toContain('sandbox="allow-scripts allow-modals"');
  expect(response.payload).toContain('src="?view=frame"');
  expect(response.payload).toContain('href="?download=1"');
  expect(response.payload).toContain(revision);
  expect(response.payload).not.toContain('<script');
  expect(response.payload).not.toContain('<p>interactive report</p>');
  expect(response.payload).not.toContain('better-auth.session_token');
  expect(member).toHaveBeenCalledWith(externalOrg, userId);
  expect(mocks.readControllerExecutionResultRow).toHaveBeenLastCalledWith(
    tenantClient(),
    org,
    evaluation,
    execution,
    revision,
  );
  expect(readVerified).not.toHaveBeenCalled();
});

test('the frame response serves the stored report with the sandbox content policy', async () => {
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `${reportUrl}?view=frame`,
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
  expect(member).toHaveBeenCalledWith(externalOrg, userId);
  expect(mocks.readControllerExecutionResultRow).toHaveBeenLastCalledWith(
    tenantClient(),
    org,
    evaluation,
    execution,
    revision,
  );
});

test('download wins over an HTML Accept and keeps the attachment response', async () => {
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `${reportUrl}?view=frame&download=1`,
    headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe' },
  });

  expect(response.statusCode).toBe(200);
  expect(responseHeaders(response)).toStrictEqual(attachmentHeaders);
  expect(response.rawPayload).toStrictEqual(Buffer.from(html));
});

test('a non-HTML Accept keeps the attachment response', async () => {
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: reportUrl,
    headers: { accept: 'application/json' },
  });

  expect(response.statusCode).toBe(200);
  expect(responseHeaders(response)).toStrictEqual(attachmentHeaders);
});

test('an unknown view value is ignored and Accept still decides the response', async () => {
  const attachment = await servers.publicApi.inject({
    method: 'GET',
    url: `${reportUrl}?view=unknown`,
    headers: { accept: 'application/json' },
  });
  const reader = await servers.publicApi.inject({
    method: 'GET',
    url: `${reportUrl}?view=unknown`,
    headers: { accept: 'text/html' },
  });
  const noAccept = await servers.publicApi.inject({
    method: 'GET',
    url: `${reportUrl}?view=unknown`,
  });

  expect(responseHeaders(attachment)).toStrictEqual(attachmentHeaders);
  expect(responseHeaders(noAccept)).toStrictEqual(attachmentHeaders);
  expect(reader.statusCode).toBe(200);
  expect(reader.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(reader.payload).toContain('src="?view=frame"');
});

test('each revision keeps its own reader label and frame bytes', async () => {
  const olderHtml = '<!doctype html><p>older interactive report</p>';
  const olderSha = createHash('sha256').update(olderHtml).digest('hex');
  const olderFile = {
    path: 'interactive-report.html',
    bytes: Buffer.byteLength(olderHtml),
    sha256: olderSha,
  };
  const olderRevision = 'c'.repeat(64);
  mocks.readControllerExecutionResultRow.mockImplementation(
    (_client: unknown, _org: string, _evaluation: string, _execution: string, requested: string) =>
      Promise.resolve({ ...reportRow, ref: { ...reportRow.ref, sha256: requested } }),
  );
  readJson.mockImplementation(({ key }: { key: string }) =>
    Promise.resolve(key.includes(olderRevision) ? olderFile : file),
  );
  readVerified.mockImplementation(({ key }: { key: string }) =>
    Promise.resolve(Readable.from(Buffer.from(key.endsWith(olderSha) ? olderHtml : html))),
  );
  const olderUrl = reportUrl.replace(revision, olderRevision);

  const reader = await servers.publicApi.inject({
    method: 'GET',
    url: olderUrl,
    headers: { accept: 'text/html' },
  });
  const frame = await servers.publicApi.inject({
    method: 'GET',
    url: `${olderUrl}?view=frame`,
    headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe' },
  });

  expect(reader.statusCode).toBe(200);
  expect(reader.headers['location']).toBeUndefined();
  expect(reader.payload).toContain(olderRevision);
  expect(reader.payload).not.toContain(revision);
  expect(frame.statusCode).toBe(200);
  expect(frame.headers['x-content-sha256']).toBe(olderSha);
  expect(frame.rawPayload).toStrictEqual(Buffer.from(olderHtml));
});

test('every browser denial returns one uniform page with no report data', async () => {
  const denied = async (url = reportUrl) => {
    const response = await servers.publicApi.inject({
      method: 'GET',
      url,
      headers: { accept: 'text/html' },
    });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(response.headers['location']).toBeUndefined();
    expect(response.headers['x-robots-tag']).toBe('noindex');
    expect(response.headers['content-security-policy']).toBe(errorContentSecurityPolicy);
    expect(response.payload).not.toContain('<p>interactive report</p>');
    const headers: OutgoingHttpHeaders = { ...response.headers };
    delete headers['date'];
    delete headers['request-id'];
    delete headers['x-request-id'];
    return { statusCode: response.statusCode, headers, payload: response.payload };
  };
  const bodies: Awaited<ReturnType<typeof denied>>[] = [];

  authenticate.mockResolvedValue({
    status: 'signed-out',
    reason: 'token-invalid-authorized-parties',
  });
  bodies.push(await denied());

  authenticate.mockResolvedValue({ status: 'signed-in', user_id: userId });
  member.mockResolvedValue(null);
  bodies.push(await denied());
  bodies.push(await denied(reportUrl.replace(externalOrg, 'org_other')));
  bodies.push(await denied(`${reportUrl}?view=frame`));

  member.mockResolvedValue('org:member');
  mocks.readControllerExecutionResultRow.mockRejectedValue(
    new ApiError(403, 'ORG_NOT_ENROLLED', 'Organization is not enrolled.'),
  );
  bodies.push(await denied());

  mocks.readControllerExecutionResultRow.mockResolvedValue(null);
  bodies.push(await denied());

  mocks.readControllerExecutionResultRow.mockResolvedValue(reportRow);
  readJson.mockResolvedValue(null);
  bodies.push(await denied());

  mocks.readControllerExecutionResultRow.mockRejectedValue(
    new ApiError(409, 'TRIAL_CHECKPOINT_UNAVAILABLE', 'Parent results are not acknowledged yet.'),
  );
  bodies.push(await denied());
  bodies.push(await denied(reportUrl.replace(revision, 'not-a-sha256')));

  const [first, ...rest] = bodies;
  expect.assert(first);
  expect(rest).toStrictEqual(rest.map(() => first));
  expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
  expect(readVerified).not.toHaveBeenCalled();
});

test('a denial inside the frame is an embeddable page with the same wording', async () => {
  member.mockResolvedValue(null);
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `${reportUrl}?view=frame`,
    headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe' },
  });

  expect(response.statusCode).toBe(404);
  expect(response.headers['content-security-policy']).toBe(errorContentSecurityPolicy);
  expect(String(response.headers['content-security-policy'])).toContain("frame-ancestors 'self'");
  expect(response.payload).toBe(reportErrorPage(404));
});

test('an identity outage is an HTML 503 page and never report bytes', async () => {
  authenticate.mockRejectedValue(
    new ApiError(503, 'ORG_IDENTITY_UNAVAILABLE', 'Identity verification is unavailable.'),
  );
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: reportUrl,
    headers: { accept: 'text/html' },
  });

  expect(response.statusCode).toBe(503);
  expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(response.headers['content-security-policy']).toBe(errorContentSecurityPolicy);
  expect(response.payload).toContain('Report temporarily unavailable');
  expect(response.payload).not.toContain('<p>interactive report</p>');
});

test('the browser route stays off when the browser configuration is absent', async () => {
  const off = await buildServers({
    ...unusedBuiltIn,
    pool,
    verifyBuiltInApiKey: () =>
      Promise.reject(new ApiError(401, 'ORG_API_KEY_INVALID', 'Invalid test credential.')),
    storage: { store, bucket },
  });
  try {
    const response = await off.publicApi.inject({ method: 'GET', url: reportUrl });
    expect(response.statusCode).toBe(404);
    expect(apiErrorResponseSchema.parse(response.json()).error.code).toBe('NOT_FOUND');
  } finally {
    await Promise.all([off.publicApi.close(), off.privateApi.close()]);
    await off.telemetry.shutdown();
  }
});

test('analysis links use the API origin and the /v1 path', () => {
  const params = { orgId: 'org_a', evaluationId: 'e', executionId: 'x', analysisId: 'a' };

  expect(browserAnalysisUrl('http://127.0.0.1:3100', params)).toBe(
    'http://127.0.0.1:3100/v1/orgs/org_a/evaluations/e/executions/x/analyses/a',
  );
});

test.each([
  { accept: 'text/html' },
  {},
  { accept: 'text/html', 'sec-fetch-dest': 'document' },
  { accept: 'application/octet-stream', 'sec-fetch-dest': 'empty' },
])('a frame request with headers %j gets the reader shell', async (headers) => {
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `${reportUrl}?view=frame`,
    headers,
  });

  expect(response.statusCode).toBe(200);
  expect(response.headers['content-security-policy']).toBe(readerContentSecurityPolicy);
  expect(response.headers['content-disposition']).toBeUndefined();
  expect(response.payload).toContain('src="?view=frame"');
  expect(readVerified).not.toHaveBeenCalled();
});
