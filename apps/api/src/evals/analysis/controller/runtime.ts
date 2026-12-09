import { chmod, chown, lstat, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { z } from 'zod';
import { parseJson } from '@malm/contracts';
import type { Database } from '../../../database/connection.ts';
import {
  withAnalysisController,
  finishAnalysis,
  type analysisControllerScope,
} from '../controller.ts';
import { analysisRuntimeUnavailableMessage } from '../selection.ts';
import type { ExecutionControllerConfig } from '../../executions/controller/config.schema.ts';
import { pinnedControllerRuntime } from '../../executions/controller/release.ts';
import { openCaptureFile } from '../../executions/controller/capture/files.ts';
import { reclaimTreeFromRuntime } from '../../executions/controller/runtime-directory.ts';

type AnalysisScope = ReturnType<typeof analysisControllerScope>;

/** Settle a row whose runtime is gone, unless its placed reviewer still needs that runtime. */
const settleUnavailableRuntime = async (pool: Database, scope: AnalysisScope) => {
  const observed = await withAnalysisController(pool, scope, (_client, value) =>
    Promise.resolve(value),
  );
  if (!observed.reviewer?.placement_requested || observed.reviewer.release_proof) {
    await finishAnalysis(pool, scope, {
      status: observed.cancel_requested_at ? 'cancelled' : 'error',
      released: true,
      message: observed.cancel_requested_at
        ? 'Analysis cancelled before model launch.'
        : analysisRuntimeUnavailableMessage,
    });
  }
};

/**
 * Resolve the analysis's pinned runtime exactly like executions do. Without its sealed runtime
 * nothing can prepare or release the row, so settle it instead of retrying forever. A cancel
 * request wins over the failure. A row with an unreleased reviewer stays held: its release needs
 * the runtime.
 */
export const resolveAnalysisRuntime = async ({
  config,
  pool,
  scope,
  artifactSha256,
}: {
  config: ExecutionControllerConfig;
  pool: Database;
  scope: AnalysisScope;
  artifactSha256: string;
}) => {
  try {
    const { runtime, manifest } = await pinnedControllerRuntime(config, artifactSha256);
    if (
      !manifest.files['dist/controller-analysis.js'] ||
      !manifest.files['dist/controller-analysis-prepare.js']
    ) {
      throw new Error('Analysis requires its original sealed preparation/reviewer runtime.');
    }
    return runtime;
  } catch (error) {
    await settleUnavailableRuntime(pool, scope);
    throw error;
  }
};

/** Create the analysis's private state root, owned by root and the controller group. */
export const analysisStateRoot = async (config: ExecutionControllerConfig, hash: string) => {
  const root = join(config.CONTROLLER_STATE_DIRECTORY, 'analyses', hash);
  await mkdir(root, { recursive: true, mode: 0o750 });
  for (const path of [dirname(root), root]) {
    await chmod(path, 0o750);
    await chown(path, 0, 2000);
    const info = await lstat(path);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.uid !== 0 ||
      info.gid !== 2000 ||
      info.mode & 0o027
    ) {
      throw new Error('Analysis requires private original controller directories.');
    }
  }
  return root;
};

/** Read one metadata file a child wrote into the runtime tree. */
export const runtimeRecord = async <S extends z.ZodType>(
  directory: string,
  path: string,
  schema: S,
): Promise<z.infer<S> | null> => {
  // Children own the runtime tree while they run; take it back before reading
  // any metadata they wrote.
  await reclaimTreeFromRuntime(directory);
  const info = await lstat(join(directory, path)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });
  if (!info) {
    return null;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 ** 2) {
    throw new Error('Analysis runtime metadata is invalid or oversized.');
  }
  const file = await openCaptureFile(directory, path, info.size);
  try {
    return schema.parse(parseJson((await file.readFile()).toString('utf8')));
  } finally {
    await file.close();
  }
};
