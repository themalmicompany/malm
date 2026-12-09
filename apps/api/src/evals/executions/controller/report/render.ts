import { mkdir, lstat, chown, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { parseJson, sha256 } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { Database } from '../../../../database/connection.ts';
import type { controllerExecutionActionSchema } from '@malm/eval-contracts';
import { controllerReportReplySchema } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { saveControllerFact } from '../state.ts';
import { childHostProof } from '../runtime/child-pod.ts';
import { runBoundedChild } from '../runtime/child.ts';
import { reclaimTreeFromRuntime } from '../runtime-directory.ts';
import { openCaptureFile } from '../capture/files.ts';
import { uploadCapturedFile } from '../capture/transfers.ts';
import { controllerReportTransfer, stageControllerReportEvidence } from './evidence.ts';
import type { controllerReportRequestedSchema as requestSchema } from './report.schema.ts';
import { controllerReportRenderedSchema as renderedSchema } from './report.schema.ts';

export type ReportJob = {
  config: ExecutionControllerConfig;
  pool: Database;
  store: ObjectStore;
  action: z.infer<typeof controllerExecutionActionSchema>;
  signal: AbortSignal;
};
export type ReportContext = ReportJob & {
  runtime: ExecutionControllerConfig;
  root: string;
  unit: string;
};
export type ReportRequest = z.infer<typeof requestSchema>;

/** Returns the emptied evidence directory inside a privately owned report directory. */
const resetReportEvidence = async (directory: string) => {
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
  return evidence;
};

const readRenderedReport = async (directory: string, stdout: string) => {
  const output = controllerReportReplySchema.parse(parseJson(stdout));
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
  return { output, bytes };
};

export const renderReport = async (context: ReportContext, request: ReportRequest) => {
  const { config, pool, store, action, signal, runtime, root, unit } = context;
  const directory = join(root, 'runtime');
  const evidence = await resetReportEvidence(directory);
  const interactive =
    action.artifact_sha256 === config.CONTROLLER_RUNTIME_SHA256 &&
    (await stageControllerReportEvidence({
      pool,
      store,
      bucket: config.S3_BUCKET,
      summary: request.summary,
      directory: evidence,
      diskBytes: action.resources.disk_mib * 1024 ** 2,
      signal,
    }));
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
  const { output, bytes } = await readRenderedReport(directory, result.stdout);
  if (interactive && !output.interactive) {
    throw new Error('The runtime did not return the interactive report.');
  }
  if (output.interactive) {
    await uploadCapturedFile(
      store,
      config.S3_BUCKET,
      controllerReportTransfer(pool, action.scope),
      directory,
      output.interactive,
      signal,
    );
  }
  const rendered = renderedSchema.parse({
    ...request,
    html: bytes.toString('utf8'),
    resources: output.resources,
    interactive: output.interactive,
  });
  await saveControllerFact(join(root, 'summary-rendered.json'), rendered);
  await rm(evidence, { recursive: true, force: true });
  return rendered;
};
