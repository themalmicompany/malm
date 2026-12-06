import { ApiError, type ActorPrincipal } from '@malm/contracts';
import { openDatabase } from '../../database/connection.ts';
import type { Transaction } from '../../database/connection.ts';
import { analysisStatusViewSchema } from '@malm/eval-contracts';
import type * as AnalysisAdmission from './admission.ts';
import type * as AnalysisArtifacts from './artifacts.ts';
import type * as ControllerExecution from '../results/controller-execution.ts';
import { createObjectStore } from '@malm/object-storage';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import {
  browserSessionNoSessionReason,
  reportBrowserAccess,
  type BrowserReportAccess,
  type BrowserSession,
} from '../../auth/built-in/browser-session.ts';
import { buildServers } from '../../server.ts';
import { unusedBuiltIn } from '../../auth/built-in/unused.fixture.ts';
import { tenantClient } from '../../database/tenant-client.fixture.ts';

const mocks = vi.hoisted(() => ({
  checkRuntimeRole: vi.fn(),
  inOrganization: vi.fn(),
  readAnalysisStatus: vi.fn(),
  publicAnalysis: vi.fn(),
  readAnalysis: vi.fn(),
  newerAnalysisStatuses: vi.fn(),
  readAnalysisCheckpoint: vi.fn(),
  readControllerExecutionResultRow: vi.fn(),
}));

vi.mock('../../database/client.ts', () => ({
  checkRuntimeRole: mocks.checkRuntimeRole,
  inOrganization: mocks.inOrganization,
}));
vi.mock('./admission.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof AnalysisAdmission>()),
  readAnalysisStatus: mocks.readAnalysisStatus,
  publicAnalysis: mocks.publicAnalysis,
  readAnalysis: mocks.readAnalysis,
  newerAnalysisStatuses: mocks.newerAnalysisStatuses,
}));
vi.mock('./artifacts.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof AnalysisArtifacts>()),
  readAnalysisCheckpoint: mocks.readAnalysisCheckpoint,
}));
vi.mock('../results/controller-execution.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ControllerExecution>()),
  readControllerExecutionResultRow: mocks.readControllerExecutionResultRow,
}));

const org = '01900000-0000-7000-8000-000000000001';
const evaluation = '40000000-0000-4000-8000-000000000002';
const execution = '40000000-0000-4000-8000-000000000003';
const analysis = '40000000-0000-4000-8000-000000000004';
const request = '40000000-0000-4000-8000-000000000005';
const externalOrg = org;
const builtInOrg = 'a'.repeat(32);
const apiOrigin = 'https://api.example.test';
const builtInSignIn = `${apiOrigin}/sign-in`;
const revision = 'b'.repeat(64);
const bucket = 'fixture-bucket';
const organization = {
  id: org,
  status: 'active' as const,
};
const url = `/v1/orgs/${org}/analyses/${analysis}`;
const viewUrl = `${apiOrigin}/v1/orgs/${externalOrg}/evaluations/${evaluation}/executions/${execution}/analyses/${analysis}`;

const status = (patch: Record<string, unknown> = {}) => ({
  id: analysis,
  evaluation_id: evaluation,
  execution_id: execution,
  source_request_id: request,
  source_sha256: 'a'.repeat(64),
  is_source_current: true,
  is_settings_current: true,
  settings_sha256: 'b'.repeat(64),
  reviewer: { coding_agent: 'codex', model: 'fixture-model' },
  status: 'completed',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:01:00.000Z',
  finished_at: '2026-01-01T00:01:00.000Z',
  cancel_requested_at: null,
  released_at: '2026-01-01T00:02:00.000Z',
  message: null,
  reused_analysis_id: null,
  output: { key: 'fixture/manifest', bytes: 100, sha256: 'c'.repeat(64) },
  ...patch,
});

const pool = openDatabase('postgresql://unused:unused@127.0.0.1:1/unused');
const store = createObjectStore({
  endpoint: 'http://127.0.0.1:9000',
  region: 'fixture',
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
});
const readJson = vi.spyOn(store, 'readJson');
let servers: Awaited<ReturnType<typeof buildServers>>;

const build = (browserReport?: BrowserReportAccess, principalOrg = externalOrg) =>
  buildServers({
    ...unusedBuiltIn,
    pool,
    verifyBuiltInApiKey: (secret) =>
      secret === 'malm_fixture'
        ? Promise.resolve({
            actor: { kind: 'api-key', id: 'built-in-key' },
            org_id: principalOrg,
          })
        : Promise.reject(new ApiError(401, 'ORG_API_KEY_INVALID', 'Invalid test credential.')),
    storage: { store, bucket },
    ...(browserReport ? { browserReport } : {}),
  });

const provider = (cookie: string, login: string, userId: string) => ({
  authenticate: vi.fn<BrowserSession['authenticate']>((request) =>
    Promise.resolve(
      request.headers.get('cookie')?.split('; ').includes(cookie)
        ? { status: 'signed-in', user_id: userId }
        : { status: 'signed-out', reason: browserSessionNoSessionReason },
    ),
  ),
  member: vi.fn<BrowserSession['member']>().mockResolvedValue('member'),
  signInUrl: (returnTo: string) => `${login}?redirect_url=${encodeURIComponent(returnTo)}`,
});

beforeAll(async () => {
  mocks.checkRuntimeRole.mockResolvedValue(undefined);
  mocks.inOrganization.mockImplementation(
    (
      _pool: unknown,
      _principal: ActorPrincipal,
      work: (client: Transaction, tenant: typeof organization) => Promise<unknown>,
    ) => work(tenantClient(), organization),
  );
  servers = await build(
    reportBrowserAccess({
      baseUrl: apiOrigin,
      session: provider('better-auth.session_token=fixture', builtInSignIn, 'built-in-user'),
      hasOrganization: (id) => Promise.resolve(id === externalOrg || id === builtInOrg),
    }),
  );
});

afterAll(async () => {
  await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
  await servers.telemetry.shutdown();
  await pool.$client.end();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readAnalysisStatus.mockResolvedValue({ id: analysis });
  mocks.publicAnalysis.mockResolvedValue(status());
});

const read = (headers?: Record<string, string>) =>
  servers.publicApi.inject({
    method: 'GET',
    url,
    headers: { authorization: 'Bearer malm_fixture', ...headers },
  });

test('without the opt-in header the analysis status stays byte-compatible', async () => {
  const response = await read();

  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual(status());
  expect(response.json()).not.toHaveProperty('view_url');
});

test('the opt-in header adds the private browser link built from the reports origin', async () => {
  const response = await read({ 'malm-analysis-view': '1' });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual({ ...status(), view_url: viewUrl });
});

test('a signed-out reader is redirected to sign in for any organization id', async () => {
  const hasOrganization = vi.fn((id: string) =>
    Promise.resolve(id === builtInOrg || id === externalOrg),
  );
  const builtIn = provider('better-auth.session_token=fixture', builtInSignIn, 'built-in-user');
  const api = await build(
    reportBrowserAccess({
      baseUrl: apiOrigin,
      session: builtIn,
      hasOrganization,
    }),
  );
  try {
    for (const orgId of [builtInOrg, 'A'.repeat(32), externalOrg, 'org_unknown']) {
      for (const suffix of [`reports/${revision}`, `analyses/${analysis}`]) {
        const path = `/orgs/${orgId}/evaluations/${evaluation}/executions/${execution}/${suffix}`;
        const response = await api.publicApi.inject({
          url: `/v1${path}`,
          headers: { accept: 'text/html' },
        });
        expect(response.statusCode).toBe(302);
        const returnTo = `${apiOrigin}/v1${path}`;
        expect(response.headers.location).toBe(
          `${builtInSignIn}?redirect_url=${encodeURIComponent(returnTo)}`,
        );
      }
    }
    expect(hasOrganization).not.toHaveBeenCalled();
    expect(builtIn.member).not.toHaveBeenCalled();
  } finally {
    await Promise.all([api.publicApi.close(), api.privateApi.close()]);
    await api.telemetry.shutdown();
  }
});

test.each([
  [externalOrg, true],
  ['A'.repeat(32), false],
  ['org_unknown', false],
] as const)(
  'an authenticated reader for org %s links and reads reports only when owned',
  async (orgId, owned) => {
    const hasOrganization = vi.fn((id: string) => Promise.resolve(id === orgId && owned));
    const builtIn = provider('better-auth.session_token=fixture', builtInSignIn, 'built-in-user');
    const api = await build(
      reportBrowserAccess({
        baseUrl: apiOrigin,
        session: builtIn,
        hasOrganization,
      }),
      orgId,
    );
    mocks.readControllerExecutionResultRow.mockResolvedValue({
      scope: {
        org_id: org,
        evaluation_id: evaluation,
        execution_id: execution,
        request_id: request,
      },
      ref: { sha256: revision },
      prefix: 'fixture',
    });
    const file = { path: 'report.html', bytes: 100, sha256: revision };
    readJson.mockResolvedValue({ ...file, path: 'interactive-report.html' });
    mocks.readAnalysis.mockResolvedValue({
      id: analysis,
      evaluation_id: evaluation,
      execution_id: execution,
      source: {},
      status: 'completed',
      output: {},
    });
    mocks.newerAnalysisStatuses.mockResolvedValue([]);
    mocks.readAnalysisCheckpoint.mockResolvedValue({
      prefix: 'fixture',
      manifest: { files: [file] },
    });
    try {
      const response = await api.publicApi.inject({
        method: 'GET',
        url,
        headers: { authorization: 'Bearer malm_fixture', 'malm-analysis-view': '1' },
      });
      expect(response.statusCode).toBe(200);
      const base = `/orgs/${org}/evaluations/${evaluation}/executions/${execution}`;
      const analysisPath = `${base}/analyses/${analysis}`;
      expect(response.json()).toStrictEqual({
        ...status(),
        view_url: owned ? `${apiOrigin}/v1${analysisPath}` : null,
      });

      const cookie = 'better-auth.session_token=fixture';
      for (const path of [`${base}/reports/${revision}`, analysisPath]) {
        const readPath = (extraCookie?: string) =>
          api.publicApi.inject({
            url: `/v1${path}`,
            headers: { cookie: extraCookie ?? cookie, accept: 'text/html' },
          });
        if (!owned) {
          expect((await readPath()).statusCode).toBe(404);
          continue;
        }
        builtIn.member.mockResolvedValue('member');
        expect((await readPath()).statusCode).toBe(200);
        expect(builtIn.member).toHaveBeenLastCalledWith(orgId, 'built-in-user');
        builtIn.member.mockResolvedValue(null);
        expect((await readPath()).statusCode).toBe(404);
      }
    } finally {
      await Promise.all([api.publicApi.close(), api.privateApi.close()]);
      await api.telemetry.shutdown();
    }
  },
);

test('the link is null when the analysis has no published output or is unreleased', async () => {
  const viewUrlOf = (response: { json: () => unknown }) =>
    analysisStatusViewSchema.parse(response.json()).view_url;
  mocks.publicAnalysis.mockResolvedValue(status({ output: null }));
  const noOutput = await read({ 'malm-analysis-view': '1' });

  mocks.publicAnalysis.mockResolvedValue(status({ released_at: null }));
  const unreleased = await read({ 'malm-analysis-view': '1' });

  expect([viewUrlOf(noOutput), viewUrlOf(unreleased)]).toStrictEqual([null, null]);
});

test('the link is null when the browser reader is not configured', async () => {
  const off = await build();
  try {
    const response = await off.publicApi.inject({
      method: 'GET',
      url,
      headers: { authorization: 'Bearer malm_fixture', 'malm-analysis-view': '1' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toStrictEqual({ ...status(), view_url: null });
  } finally {
    await Promise.all([off.publicApi.close(), off.privateApi.close()]);
    await off.telemetry.shutdown();
  }
});

test('a failed ownership lookup is unavailable and never falls through to a denial', async () => {
  const builtIn = provider('better-auth.session_token=fixture', builtInSignIn, 'built-in-user');
  const api = await build(
    reportBrowserAccess({
      baseUrl: apiOrigin,
      session: builtIn,
      hasOrganization: () => Promise.reject(new Error('ownership lookup unavailable')),
    }),
  );
  try {
    for (const suffix of [`reports/${revision}`, `analyses/${analysis}`]) {
      const response = await api.publicApi.inject({
        url: `/v1/orgs/${externalOrg}/evaluations/${evaluation}/executions/${execution}/${suffix}`,
        headers: { cookie: 'better-auth.session_token=fixture', accept: 'text/html' },
      });

      expect(response.statusCode).toBe(503);
      expect(response.payload).toContain('Report temporarily unavailable');
    }
    expect(builtIn.member).not.toHaveBeenCalled();
  } finally {
    await Promise.all([api.publicApi.close(), api.privateApi.close()]);
    await api.telemetry.shutdown();
  }
});
