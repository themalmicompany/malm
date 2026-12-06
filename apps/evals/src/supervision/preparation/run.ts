import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseJson, toJsonValue } from '@malm/contracts';
import { preparedEvalCandidateSchema, preparationOptionsFromRequest } from '@malm/eval-contracts';
import type { JsonValue } from '@malm/contracts';
import type { preparationProgressEventSchema } from '@malm/eval-contracts';
import { createPreparationSlice } from '../../preparation/docker/resources.ts';
import { finishPreparationDocker } from '../../preparation/docker/finish.ts';
import { preparationSliceName } from '../../preparation/docker/scope.ts';
import {
  preparationPodRunner,
  preparationPodRunnerEnvironment,
} from '../../preparation/pod-mode.ts';
import type { z } from 'zod';
import { durableDirectory } from '../journal.ts';
import { executionUnit, runScoped, scopeStopped } from '../process.ts';
import { workerPreparationRequestSchema } from '../assignment.schema.ts';

export const runPreparationRequest = async (
  input: z.infer<typeof workerPreparationRequestSchema>,
  release: string,
  signal: AbortSignal,
  logDirectory: string,
  beforeEntry?: () => Promise<void>,
  onProgress?: (stage: z.infer<typeof preparationProgressEventSchema>) => Promise<unknown>,
) => {
  const request = workerPreparationRequestSchema.parse(input);
  const preparation = preparationOptionsFromRequest(request);
  if (preparationPodRunner() === 'pod') {
    // The pod is the scope. The entry runs in this process tree, reaches its first
    // Docker-backed step and refuses there without a systemd slice or socket.
    await mkdir(dirname(preparation.directory), { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    const child = spawn(process.execPath, [join(release, 'dist/prepare.js')], {
      env: {
        ...process.env,
        [preparationPodRunnerEnvironment]: 'pod',
      },
      signal,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    child.stdout.on('data', (part: Buffer) => {
      stdoutBytes += part.length;
      if (stdoutBytes > 4 * 1024 ** 2) {
        child.kill('SIGKILL');
        return;
      }
      stdout.push(part);
    });
    child.stderr.on('data', (part: Buffer) => {
      stderrBytes += part.length;
      if (stderrBytes <= 65536) {
        stderr.push(part);
      }
    });
    // A failing entry can close stdin before the request is written.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (code !== 0) {
      const detail = Buffer.concat(stderr).toString('utf8').trim();
      let message = detail;
      try {
        const reply = parseJson(detail);
        if (
          typeof reply === 'object' &&
          reply !== null &&
          'error' in reply &&
          typeof reply['error'] === 'string'
        ) {
          message =
            reply['error'] +
            ('message' in reply && typeof reply['message'] === 'string'
              ? ': ' + reply['message']
              : '');
        }
      } catch {
        // Preserve a non-JSON failure as its raw, bounded text.
      }
      throw new Error(
        message || 'Pod-mode preparation entry failed before it could report a result.',
      );
    }
    return preparedEvalCandidateSchema.parse(parseJson(Buffer.concat(stdout).toString('utf8')));
  }
  await durableDirectory(dirname(preparation.directory));
  signal.throwIfAborted();
  await createPreparationSlice(preparation);
  signal.throwIfAborted();
  await beforeEntry?.();
  const unit = executionUnit(request.execution_id, request.owner_epoch, 'prepare');
  let reply: JsonValue = null;
  let failure: Error | null = null;
  let reporting = Promise.resolve();
  let lastStage = '';
  try {
    reply = await runScoped({
      entry: join(release, 'dist/prepare.js'),
      unit,
      parent_slice: preparationSliceName(preparation.owner),
      preparation_protocol: 'owner_before_work_v1',
      body: toJsonValue(request),
      environment:
        process.env['MALM_LOCAL_INTERNAL_BUILDER'] === '1'
          ? { MALM_LOCAL_INTERNAL_BUILDER: '1' }
          : {},
      resources: preparation.resources,
      signal,
      log_directory: logDirectory,
      onPreparationProgress: (event) => {
        if (event.stage === lastStage) {
          return;
        }
        lastStage = event.stage;
        reporting = reporting
          .then(async () => {
            await onProgress?.(event);
          })
          .catch(() => {});
      },
    });
  } catch (error) {
    failure = error instanceof Error ? error : new Error('Preparation failed.', { cause: error });
  }

  await reporting;
  if (!(await scopeStopped(unit))) {
    throw new Error('Preparation Node scope stop is unproven; resource ownership is held.');
  }
  await finishPreparationDocker(preparation);
  if (failure) {
    throw failure;
  }
  return preparedEvalCandidateSchema.parse(reply);
};
