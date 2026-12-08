import { createHash } from 'node:crypto';
import { chmod, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Database } from '../../apps/api/src/database/connection.ts';
import type { createObjectStore } from '../../packages/object-storage/src/objects.ts';
import type { ExecutionControllerConfig } from '../../apps/api/src/evals/executions/controller/config.schema.ts';
import { config as frozenConfig } from '../../apps/evals/src/execution/rerun.fixture.ts';

/** The database, controller and storage a capture suite runs against; filled by its hooks. */
export class CaptureSuite {
  url = '';
  declare admin: Database;
  declare controller: Database;
  connections: Database[] = [];
  declare config: ExecutionControllerConfig;
  declare store: ReturnType<typeof createObjectStore>;
}

export const bucket = 'test';
export const org = '82000000-0000-4000-8000-000000000001';
export const evaluation = '82000000-0000-4000-8000-000000000002';
export const trialId = 'scenario-0-coding-agent-0-repeat-1';
export const artifact = 'b'.repeat(64);
export const resources = {
  concurrency: 1,
  cpu_millis: 1000,
  memory_mib: 3072,
  disk_mib: 16384,
  pids: 256,
  timeout_seconds: 120,
  model_calls: 16,
  model_tokens: 524288,
};
export const frozen = { ...frozenConfig, evaluation_id: evaluation };
export const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
export const recordPath = `trials/${trialId}/attempts/1/trial.json`;
export const makeWritable = async (path: string): Promise<void> => {
  await chmod(path, 0o700).catch(() => undefined);
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await makeWritable(join(path, entry.name));
    }
  }
};
