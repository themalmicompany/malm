import { mkdir, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { z } from 'zod';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import { controllerExecutionCheckpointSchema, nativeCheckpointLimits } from '@malm/eval-contracts';
import { handleControllerReportFailure, controllerReportKey } from '../actions/report.ts';
import {
  readControllerReportPage,
  grantControllerReportTransfer,
  acknowledgeControllerReportPage,
} from '../actions/report-pages.ts';
import {
  grantControllerReportEvidenceTransfer,
  readControllerReportSummary,
  commitControllerReport,
} from '../actions/report-commit.ts';
import { readControllerActionWork } from '../actions/ownership.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { pinnedControllerRuntime } from '../release.ts';
import { childHostProof } from '../runtime/child-pod.ts';
import { renderReport, type ReportJob, type ReportRequest, type ReportContext } from './render.ts';

import {
  controllerReportRequestedSchema as requestSchema,
  controllerReportRenderedSchema as renderedSchema,
} from './report.schema.ts';

type ReportRendered = z.infer<typeof renderedSchema>;

const assertCoordinatorDirectories = async (root: string) => {
  await mkdir(root, { recursive: true, mode: 0o750 });
  for (const path of [dirname(root), root]) {
    const info = await lstat(path);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.uid !== 0 ||
      info.gid !== 2000 ||
      info.mode & 0o027
    ) {
      throw new Error('Parent reporting requires its installed private coordinator directories.');
    }
  }
};

const publishResultPages = async ({ config, pool, store, action, signal }: ReportJob) => {
  const scope = action.scope;
  for (;;) {
    signal.throwIfAborted();
    const page = await readControllerReportPage(pool, scope);
    if (!page) {
      break;
    }
    const body = canonicalJson(toJsonValue(page));
    const ref = {
      key: controllerReportKey(scope, body.hash, 'page'),
      sha256: body.hash,
      bytes: body.bytes.length,
    };
    const first = page.entries[0];
    if (!first) {
      throw new Error('A result page must contain its selected ordinal.');
    }
    await grantControllerReportTransfer(pool, scope, {
      reference: ref,
      kind: 'page',
      nextOrdinal: first.ordinal,
      entries: page.entries.length,
    });
    const saved = await store.putJson(
      { bucket: config.S3_BUCKET, key: ref.key },
      parseJson(Buffer.from(body.bytes).toString('utf8')),
      { maxBytes: nativeCheckpointLimits.metadata, signal },
    );
    if (saved.sha256 !== ref.sha256 || saved.bytes !== ref.bytes) {
      throw new Error('Result index bytes changed.');
    }
    await acknowledgeControllerReportPage(pool, scope, ref);
  }
};

const frozenReportRequest = async ({ pool, action, root }: ReportContext) => {
  const scope = action.scope;
  let request = await optionalControllerFact(join(root, 'summary-requested.json'), requestSchema);
  if (!request) {
    request = requestSchema.parse({
      scope,
      artifact_sha256: action.artifact_sha256,
      summary: await readControllerReportSummary(pool, scope),
    });
    await saveControllerFact(join(root, 'summary-requested.json'), request);
  }
  if (
    canonicalJson(toJsonValue(request.scope)).hash !== canonicalJson(toJsonValue(scope)).hash ||
    request.artifact_sha256 !== action.artifact_sha256
  ) {
    throw new Error('Report snapshot differs from its original action.');
  }
  return request;
};

const publishReport = async (
  context: ReportContext,
  request: ReportRequest,
  rendered: ReportRendered,
) => {
  const { config, pool, store, action, signal, runtime, unit } = context;
  const scope = action.scope;
  if (
    canonicalJson(
      toJsonValue({
        scope: rendered.scope,
        artifact_sha256: rendered.artifact_sha256,
        summary: rendered.summary,
      }),
    ).hash !== canonicalJson(toJsonValue(request)).hash
  ) {
    throw new Error('Rendered summary differs from its frozen snapshot.');
  }
  const html = Buffer.from(rendered.html);
  const manifest = controllerExecutionCheckpointSchema.parse({
    ...request.summary,
    inline_report_html: rendered.html,
    files: [{ path: 'report.html', bytes: html.length, sha256: sha256(html) }],
  });
  const body = canonicalJson(toJsonValue(manifest));
  const ref = {
    key: controllerReportKey(scope, body.hash, 'manifest'),
    sha256: body.hash,
    bytes: body.bytes.length,
  };
  if (rendered.interactive) {
    const descriptor = toJsonValue(rendered.interactive);
    await grantControllerReportEvidenceTransfer(pool, scope, {
      bytes: canonicalJson(descriptor).bytes.length * 2,
      operations: 2,
    });
    await store.putJson(
      { bucket: config.S3_BUCKET, key: controllerReportKey(scope, ref.sha256, 'interactive') },
      descriptor,
      { maxBytes: 4096, signal },
    );
  }
  await grantControllerReportTransfer(pool, scope, {
    reference: ref,
    kind: 'manifest',
    nextOrdinal: 0,
    entries: 0,
  });
  const saved = await store.putJson(
    { bucket: config.S3_BUCKET, key: ref.key },
    parseJson(Buffer.from(body.bytes).toString('utf8')),
    { maxBytes: nativeCheckpointLimits.metadata, signal },
  );
  if (saved.sha256 !== ref.sha256 || saved.bytes !== ref.bytes) {
    throw new Error('Parent checkpoint bytes changed.');
  }
  await childHostProof(runtime, unit);
  await commitControllerReport(pool, scope, { manifest, reference: ref });
  console.log(
    JSON.stringify({
      event: 'controller_report_finished',
      execution_id: scope.execution_id,
      checkpoint_sha256: ref.sha256,
    }),
  );
};

/** Metadata retries are safe; no report operation can invoke trial code or a model client. */
export const runControllerReport = async (job: ReportJob) => {
  const { config, pool, action } = job;
  const scope = action.scope;
  const current = (await readControllerActionWork(pool, scope)).controller_action;
  if (
    current.phase === 'report' &&
    current.state === 'finished' &&
    current.report?.final_checkpoint
  ) {
    return;
  }
  const { runtime } = await pinnedControllerRuntime(config, action.artifact_sha256);
  const hash = canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
  const root = join(config.CONTROLLER_STATE_DIRECTORY, 'reports', hash);
  await assertCoordinatorDirectories(root);
  const context = { ...job, runtime, root, unit: `malm-report-${hash}` };
  try {
    await publishResultPages(job);
    const request = await frozenReportRequest(context);
    await childHostProof(runtime, context.unit);
    const rendered =
      (await optionalControllerFact(join(root, 'summary-rendered.json'), renderedSchema)) ??
      (await renderReport(context, request));
    await publishReport(context, request, rendered);
  } catch (error) {
    await handleControllerReportFailure(pool, scope, error);
    throw error;
  }
};
