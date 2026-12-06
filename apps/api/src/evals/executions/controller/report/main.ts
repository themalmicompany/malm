import { mkdir, lstat, chown, chmod, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { Database } from '../../../../database/connection.ts';
import type { controllerExecutionActionSchema } from '@malm/eval-contracts';
import {
  controllerExecutionCheckpointSchema,
  nativeCheckpointLimits,
  controllerReportReplySchema,
} from '@malm/eval-contracts';
import {
  readControllerReportPage,
  grantControllerReportTransfer,
  grantControllerReportEvidenceTransfer,
  acknowledgeControllerReportPage,
  readControllerReportSummary,
  commitControllerReport,
  handleControllerReportFailure,
  controllerReportKey,
} from '../actions/report.ts';
import { readControllerActionWork } from '../actions/ownership.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { pinnedControllerRuntime } from '../release.ts';
import { childHostProof } from '../runtime/child-pod.ts';
import { runBoundedChild } from '../runtime/child.ts';
import { reclaimTreeFromRuntime } from '../runtime-directory.ts';
import { openCaptureFile } from '../capture/files.ts';
import { uploadCapturedFile } from '../capture/transfers.ts';
import { controllerReportTransfer, stageControllerReportEvidence } from './evidence.ts';

import {
  controllerReportRequestedSchema as requestSchema,
  controllerReportRenderedSchema as renderedSchema,
} from './report.schema.ts';

/** Metadata retries are safe; no report operation can invoke trial code or a model client. */
export const runControllerReport = async (
  config: ExecutionControllerConfig,
  pool: Database,
  store: ObjectStore,
  action: z.infer<typeof controllerExecutionActionSchema>,
  signal: AbortSignal,
) => {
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
  const unit = `malm-report-${hash}`;
  try {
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
      await grantControllerReportTransfer(
        pool,
        scope,
        ref,
        'page',
        first.ordinal,
        page.entries.length,
      );
      const saved = await store.putJson(
        { bucket: config.S3_BUCKET, key: ref.key },
        parseJson(Buffer.from(body.bytes).toString('utf8')),
        nativeCheckpointLimits.metadata,
        signal,
      );
      if (saved.sha256 !== ref.sha256 || saved.bytes !== ref.bytes) {
        throw new Error('Result index bytes changed.');
      }
      await acknowledgeControllerReportPage(pool, scope, ref);
    }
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
    await childHostProof(runtime, unit);
    let rendered = await optionalControllerFact(
      join(root, 'summary-rendered.json'),
      renderedSchema,
    );
    if (!rendered) {
      const directory = join(root, 'runtime');
      await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') {
          throw error;
        }
      });
      const info = await lstat(directory);
      if (
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        ![0, 2000].includes(info.uid) ||
        info.mode & 0o077
      ) {
        throw new Error('Report output directory is not privately owned.');
      }
      // A crashed attempt may have left the whole tree runtime-owned. Take it
      // back before replacing the evidence.
      await reclaimTreeFromRuntime(directory);
      const evidence = join(directory, 'evidence');
      await rm(evidence, { recursive: true, force: true });
      await mkdir(evidence, { mode: 0o700 });
      await chmod(evidence, 0o750);
      await chown(evidence, 0, 2000);
      const interactive =
        action.artifact_sha256 === config.CONTROLLER_RUNTIME_SHA256 &&
        (await stageControllerReportEvidence(
          pool,
          store,
          config.S3_BUCKET,
          request.summary,
          evidence,
          action.resources.disk_mib * 1024 ** 2,
          signal,
        ));
      const result = await runBoundedChild(
        runtime,
        {
          unit,
          directory,
          entry: 'controller-report.js',
          diskMiB: action.resources.disk_mib,
          invocation: {
            directory,
            summary: request.summary,
            ...(interactive ? { interactive } : {}),
          },
        },
        signal,
      );
      await saveControllerFact(join(root, `render-exit-${randomUUID()}.json`), result);
      await childHostProof(runtime, unit);
      if (result.code !== 0) {
        throw new Error('Offline parent report generation failed.');
      }
      // The renderer has stopped; reclaim its whole tree before the controller
      // reads the 0600 report and removes the evidence.
      await reclaimTreeFromRuntime(directory);
      const output = controllerReportReplySchema.parse(parseJson(result.stdout));
      if (output.path !== join(directory, 'report.html')) {
        throw new Error('Report output escaped its private directory.');
      }
      const file = await openCaptureFile(directory, 'report.html', output.bytes);
      let bytes: Buffer;
      try {
        bytes = await file.readFile();
      } finally {
        await file.close();
      }
      if (sha256(bytes) !== output.sha256) {
        throw new Error('Report bytes changed after its renderer stopped.');
      }
      if (interactive && !output.interactive) {
        throw new Error('The runtime did not return the interactive report.');
      }
      if (output.interactive) {
        await uploadCapturedFile(
          store,
          config.S3_BUCKET,
          controllerReportTransfer(pool, scope),
          directory,
          output.interactive,
          signal,
        );
      }
      rendered = renderedSchema.parse({
        ...request,
        html: bytes.toString('utf8'),
        resources: output.resources,
        interactive: output.interactive,
      });
      await saveControllerFact(join(root, 'summary-rendered.json'), rendered);
      await rm(evidence, { recursive: true, force: true });
    }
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
      await grantControllerReportEvidenceTransfer(
        pool,
        scope,
        canonicalJson(descriptor).bytes.length * 2,
        2,
      );
      await store.putJson(
        { bucket: config.S3_BUCKET, key: controllerReportKey(scope, ref.sha256, 'interactive') },
        descriptor,
        4096,
        signal,
      );
    }
    await grantControllerReportTransfer(pool, scope, ref, 'manifest', 0, 0);
    const saved = await store.putJson(
      { bucket: config.S3_BUCKET, key: ref.key },
      parseJson(Buffer.from(body.bytes).toString('utf8')),
      nativeCheckpointLimits.metadata,
      signal,
    );
    if (saved.sha256 !== ref.sha256 || saved.bytes !== ref.bytes) {
      throw new Error('Parent checkpoint bytes changed.');
    }
    await childHostProof(runtime, unit);
    await commitControllerReport(pool, scope, manifest, ref);
    console.log(
      JSON.stringify({
        event: 'controller_report_finished',
        execution_id: scope.execution_id,
        checkpoint_sha256: ref.sha256,
      }),
    );
  } catch (error) {
    await handleControllerReportFailure(pool, scope, error);
    throw error;
  }
};
