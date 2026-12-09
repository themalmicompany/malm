import { createHash } from 'node:crypto';
import type { OutgoingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import { ApiError } from '@malm/contracts';
import type * as ControllerExecutionService from '../controller-execution.ts';
import { expect, test, vi } from 'vitest';
import { frameContentSecurityPolicy } from './interactive-report.ts';
import { reportErrorPage } from './reader-page.ts';
import { tenantClient } from '../../../database/tenant-client.fixture.ts';
import {
  org,
  evaluation,
  execution,
  userId,
  html,
  sha256,
  bytes,
  file,
  revision,
  reportUrl,
  attachmentHeaders,
  errorContentSecurityPolicy,
  readerContentSecurityPolicy,
  reportRow,
  readJson,
  readVerified,
  authenticate,
  member,
  responseHeaders,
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
  expect(member).toHaveBeenCalledWith(org, userId);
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
  expect(member).toHaveBeenCalledWith(org, userId);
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
  // The row follows the revision the route asked for (the call's fifth argument).
  mocks.readControllerExecutionResultRow.mockImplementation(() =>
    Promise.resolve({
      ...reportRow,
      ref: {
        ...reportRow.ref,
        sha256: String(mocks.readControllerExecutionResultRow.mock.lastCall?.[4]),
      },
    }),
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
  bodies.push(await denied(reportUrl.replace(org, 'org_other')));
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
