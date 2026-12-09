import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiError } from '@malm/contracts';
import type { ActorPrincipal, Organization } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { Database, Transaction } from '../../../database/connection.ts';
import type { z } from 'zod';
import { newerAnalysisStatuses, publicAnalysis, readAnalysis } from '../../analysis/admission.ts';
import { readAnalysisCheckpoint } from '../../analysis/artifacts.ts';
import { readControllerExecutionResultRow } from '../controller-execution.ts';
import {
  browserSessionNoSessionReason,
  type BrowserReportAccess,
} from '../../../auth/built-in/browser-session.ts';
import { inOrganization } from '../../../database/client.ts';
import { requestTransferSignal } from '../../transfer.ts';
import {
  browserAnalysisParamsSchema,
  browserOrganizationIdSchema,
  browserReportParamsSchema,
  browserReportQuerySchema,
} from './browser-report.schema.ts';
import { analysisStateLabels } from './analysis-state.ts';
import { readInteractiveReportFile, sendInteractiveReportFile } from './interactive-report.ts';
import { readerHeaders, readerPage, reportErrorHeaders, reportErrorPage } from './reader-page.ts';

export const browserReportApiPath =
  '/v1/orgs/:orgId/evaluations/:evaluationId/executions/:executionId/reports/:revision';
export const browserAnalysisApiPath =
  '/v1/orgs/:orgId/evaluations/:evaluationId/executions/:executionId/analyses/:analysisId';

/** The public browser link the CLI prints for one analysis view. */
export const browserAnalysisUrl = (
  origin: string,
  params: { orgId: string; evaluationId: string; executionId: string; analysisId: string },
) =>
  new URL(
    `/v1/orgs/${params.orgId}/evaluations/${params.evaluationId}/executions/${params.executionId}/analyses/${params.analysisId}`,
    origin,
  ).href;

type BrowserReportOptions = BrowserReportAccess & {
  pool: Database;
  store: ObjectStore;
  bucket: string;
  reportActor?: (
    request: FastifyRequest,
    actor: { user_id: string; role: string; org_id: string },
  ) => void;
};

/** One loaded page: the stored frame bytes and the reader HTML that embeds them. */
type LoadedReport = {
  prefix: string;
  file: { path: string; bytes: number; sha256: string };
  reader: string;
  downloadName: string;
};

const notFound = () => new ApiError(404, 'NOT_FOUND', 'Resource not found.');

const reportLink = (request: FastifyRequest, origin: string) => {
  const incoming = new URL(request.url, origin);
  const target = new URL(origin);
  target.pathname = incoming.pathname;
  target.search = incoming.search;
  return target.href;
};

const sessionRequest = (request: FastifyRequest, options: BrowserReportOptions) => {
  // Only forward the headers the session verifier needs, so it always sees the
  // public reports URL and this route stays cookie-only.
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (
      !['cookie', 'referer', 'origin', 'user-agent', 'accept'].includes(name) &&
      !name.startsWith('sec-fetch-')
    ) {
      continue;
    }
    if (typeof value === 'string') {
      headers.set(name, value);
    } else if (Array.isArray(value)) {
      headers.set(name, value.join(', '));
    }
  }
  return new Request(reportLink(request, options.reportsOrigin), {
    method: request.method,
    headers,
  });
};

const redirectToSignIn = (reply: FastifyReply, location: string) =>
  reply.code(302).header('Cache-Control', 'no-store').header('Location', location).send();

/**
 * Denials are indistinguishable from an unknown report. Infrastructure failures keep
 * their own status and never carry report bytes.
 */
const deny = (error: unknown): never => {
  if (error instanceof ApiError && error.status !== 503) {
    throw notFound();
  }
  throw error;
};

/** A browser navigation (not `curl`, scripts or the existing attachment tests). */
const acceptsHtml = (accept: string | undefined): boolean =>
  (accept ?? '')
    .split(',')
    .some((range) => range.split(';')[0]?.trim().toLowerCase() === 'text/html');

type ReportMode = 'attachment' | 'reader' | 'frame';

/**
 * `download` wins and only `view=frame` is special. Any other `view` value is
 * ignored, so the response still follows `Accept` exactly like an unparameterised link.
 */
const reportMode = (request: FastifyRequest): ReportMode => {
  const query = browserReportQuerySchema.safeParse(request.query);
  if (query.success && query.data.download === '1') {
    return 'attachment';
  }
  if (query.success && query.data.view === 'frame') {
    return request.headers['sec-fetch-dest'] === 'iframe' ? 'frame' : 'reader';
  }
  return acceptsHtml(request.headers.accept) ? 'reader' : 'attachment';
};

const sendReaderPage = (reply: FastifyReply, page: string) =>
  reply.headers(readerHeaders).send(page);

const sendReportErrorPage = (reply: FastifyReply, status: 404 | 503) =>
  reply.code(status).headers(reportErrorHeaders).send(reportErrorPage(status));

/**
 * A browser gets the uniform error page for a denial (404) or an outage (503).
 * Anything else, and any non-browser caller, gets the original error.
 */
const sendReportFailure = (request: FastifyRequest, reply: FastifyReply, error: unknown) => {
  if (!acceptsHtml(request.headers.accept)) {
    throw error;
  }
  const status =
    error instanceof ApiError && error.status === 503
      ? 503
      : error instanceof ApiError
        ? 404
        : null;
  if (status === null) {
    throw error;
  }
  return sendReportErrorPage(reply, status);
};

/**
 * Authenticates the session and checks live membership. A missing session
 * returns the sign-in location; every other failure is a uniform denial.
 */
const browserAccess = async <Params extends { orgId: string }>(
  request: FastifyRequest<{ Params: { orgId: string } }>,
  options: BrowserReportOptions,
  paramsSchema: z.ZodType<Params>,
) => {
  const orgId = browserOrganizationIdSchema.safeParse(request.params.orgId);
  if (!orgId.success) {
    throw notFound();
  }
  const access = await options.authenticate(sessionRequest(request, options), orgId.data);
  if (!access) {
    throw notFound();
  }
  const { session, state } = access;
  if (state.status === 'signed-out') {
    if (state.reason === browserSessionNoSessionReason) {
      return { signIn: session.signInUrl(reportLink(request, options.reportsOrigin)) };
    }
    throw notFound();
  }
  const params = paramsSchema.safeParse(request.params);
  if (!params.success) {
    throw notFound();
  }
  const role = await session.member(params.data.orgId, state.user_id);
  if (!role) {
    throw notFound();
  }
  return { userId: state.user_id, role, params: params.data };
};

/**
 * One authenticated browser read shared by the report and analysis links:
 * authenticate → sign-in redirect → params → membership → tenant transaction →
 * deny/404/503. Each route supplies its own params and loader.
 */
const browserSessionRoute = <Params extends { orgId: string }>(
  api: FastifyInstance,
  options: BrowserReportOptions,
  route: {
    path: string;
    paramsSchema: z.ZodType<Params>;
    load: (read: {
      client: Transaction;
      org: Organization;
      params: Params;
      signal: AbortSignal;
    }) => Promise<LoadedReport>;
  },
) => {
  api.get<{ Params: { orgId: string } }>(
    route.path,
    { exposeHeadRoute: false, config: { access: 'browser_session' } },
    async (request, reply) => {
      const mode = reportMode(request);
      try {
        const access = await browserAccess(request, options, route.paramsSchema);
        if ('signIn' in access) {
          return await redirectToSignIn(reply, access.signIn);
        }
        // The session and the live membership check already bound this principal;
        // the tenant key accepts both retained and built-in organization IDs.
        const principal: ActorPrincipal = {
          actor: { kind: 'user', id: access.userId },
          org_id: access.params.orgId,
        };
        const transfer = requestTransferSignal(request, reply);
        try {
          const loaded = await inOrganization(options.pool, principal, (client, org) =>
            route.load({ client, org, params: access.params, signal: transfer.signal }),
          ).catch(deny);
          options.reportActor?.(request, {
            user_id: access.userId,
            role: access.role,
            org_id: access.params.orgId,
          });
          if (mode === 'reader') {
            return await sendReaderPage(reply, loaded.reader);
          }
          return await sendInteractiveReportFile(
            reply,
            options.store,
            options.bucket,
            loaded,
            loaded.file,
            transfer.signal,
            mode,
            loaded.downloadName,
          );
        } finally {
          transfer.close();
        }
      } catch (error) {
        return sendReportFailure(request, reply, error);
      }
    },
  );
};

export const browserReportRoutes = (api: FastifyInstance, options: BrowserReportOptions) => {
  browserSessionRoute(api, options, {
    path: browserReportApiPath,
    paramsSchema: browserReportParamsSchema,
    load: async ({ client, org, params, signal }) => {
      const row = await readControllerExecutionResultRow(
        client,
        org.id,
        params.evaluationId,
        params.executionId,
        params.revision,
      ).catch(deny);
      if (!row) {
        throw notFound();
      }
      const file = await readInteractiveReportFile(
        options.store,
        options.bucket,
        row,
        signal,
      ).catch(deny);
      if (!file) {
        throw notFound();
      }
      return {
        prefix: row.prefix,
        file,
        reader: readerPage(params.revision),
        downloadName: 'report.html',
      };
    },
  });
  browserSessionRoute(api, options, {
    path: browserAnalysisApiPath,
    paramsSchema: browserAnalysisParamsSchema,
    load: async ({ client, org, params, signal }) => {
      const row = await readAnalysis(client, org.id, params.analysisId);
      if (
        row.execution_id !== params.executionId ||
        row.evaluation_id !== params.evaluationId ||
        !row.output
      ) {
        throw notFound();
      }
      const labels = analysisStateLabels(
        row,
        await publicAnalysis(client, row),
        await newerAnalysisStatuses(client, row),
      );
      const checkpoint = await readAnalysisCheckpoint(options.store, options.bucket, row, signal);
      const file = checkpoint.manifest.files.find((entry) => entry.path === 'report.html');
      if (!file) {
        throw notFound();
      }
      return {
        prefix: checkpoint.prefix,
        file,
        // The analysis variant ignores the report revision argument.
        reader: readerPage('', { id: row.id, labels }),
        downloadName: 'analysis-report.html',
      };
    },
  });
};
