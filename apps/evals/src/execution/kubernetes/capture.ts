import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { boundedRuntimeScope, computeGreeting } from './bounded-scope.ts';
import { parseJson } from '@malm/contracts';
import {
  computeCaptureDirectory,
  controllerComputeWorkspace,
  controllerCaptureInvocationSchema,
  controllerCaptureResultSchema,
} from '@malm/eval-contracts';
import { collectTrialCheckpoint } from '../../supervision/capture/collect.ts';

import { readBoundedStdin } from '../../runtime/bounded-stdin.ts';
import { exportComputeCapture } from './capture-export.ts';

const collect = async () => {
  const compute = process.argv[2] === '--compute-stdio';
  const computeScope = compute ? await computeGreeting(import.meta.url) : undefined;
  const text = await readBoundedStdin(2 * 1024 ** 2, 'Capture invocation exceeds its allowance.');
  const invocation = controllerCaptureInvocationSchema.parse(parseJson(text));
  if (compute !== (invocation.collection.compute_workspace === true)) {
    throw new Error('Compute capture requires its pod-bound stream.');
  }
  if (!compute) {
    await boundedRuntimeScope();
  }
  if (compute) {
    const { collection } = invocation;
    const spool = computeCaptureDirectory(collection.identity);
    if (
      computeScope?.release !== collection.identity.release_hash ||
      collection.controller_directory !== controllerComputeWorkspace ||
      collection.directory !== join(controllerComputeWorkspace, 'run') ||
      collection.spool_directory !== join(spool, 'checkpoint')
    ) {
      throw new Error('Compute capture differs from its sealed release or workspace.');
    }
    await mkdir(spool, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    });
  }
  const captured = await collectTrialCheckpoint(invocation.collection);
  const result = controllerCaptureResultSchema.parse({
    protocol: 'controller_capture_v1',
    directory: captured.directory,
    manifest: captured.manifest,
    sha256: captured.sha256,
  });
  process.stdout.write((compute ? 'result ' : '') + JSON.stringify(result) + '\n');
};

if (process.argv[2] === '--compute-export') {
  await exportComputeCapture(import.meta.url, process.argv[3], process.argv[4]);
} else {
  await collect();
}
