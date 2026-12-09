import type { OutgoingHttpHeaders } from 'node:http';
import { ApiError, apiErrorResponseSchema } from '@malm/contracts';
import type * as ControllerExecutionService from '../controller-execution.ts';
import { expect, test, vi } from 'vitest';
import { buildServers } from '../../../server.ts';
import { browserAnalysisUrl } from './browser-report.ts';
import { unusedBuiltIn } from '../../../auth/built-in/unused.fixture.ts';
import { tenantClient } from '../../../database/tenant-client.fixture.ts';
import {
  org,
  evaluation,
  execution,
  requestId,
  userId,
  reportsOrigin,
  bucket,
  html,
  sha256,
  file,
  revision,
  prefix,
  reportUrl,
  browserUrl,
  attachmentHeaders,
  reportRow,
  pool,
  store,
  readJson,
  readVerified,
  authenticate,
  member,
  signInUrl,
  responseHeaders,
  signInLocation,
  servers,
  useBrowserReportServers,
} from './browser-report.fixture.ts';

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

useBrowserReportServers(mocks);

test('a member of the owning organization downloads the report revision as an attachment', async () => {
  const response = await servers.publicApi.inject({ method: 'GET', url: reportUrl });

  expect(response.statusCode).toBe(200);
  expect(responseHeaders(response)).toStrictEqual(attachmentHeaders);
  expect(response.rawPayload).toStrictEqual(Buffer.from(html));
  expect(member).toHaveBeenCalledWith(org, userId);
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
    expect.objectContaining({ maxBytes: 4096 }),
  );
  expect(readJson.mock.lastCall?.[2]?.signal).toBeInstanceOf(AbortSignal);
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
      referer: `${reportsOrigin}/v1/orgs/${org}`,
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
    referer: `${reportsOrigin}/v1/orgs/${org}`,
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
    url: reportUrl.replace(org, 'org_other'),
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
    url: reportUrl.replace(org, builtInOrg),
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
