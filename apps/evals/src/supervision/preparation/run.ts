import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { preparedEvalCandidateSchema, preparationOptionsFromRequest } from '@malm/eval-contracts';
import type { z } from 'zod';
import { workerPreparationRequestSchema } from '../assignment.schema.ts';

/** The pod is the scope: the entry runs in this process tree and refuses at its first Docker-backed step. */
export const runPreparationRequest = async (
  input: z.infer<typeof workerPreparationRequestSchema>,
  release: string,
  signal: AbortSignal,
) => {
  const request = workerPreparationRequestSchema.parse(input);
  const preparation = preparationOptionsFromRequest(request);
  await mkdir(dirname(preparation.directory), { recursive: true, mode: 0o700 });
  signal.throwIfAborted();
  const child = spawn(process.execPath, [join(release, 'dist/prepare.js')], {
    env: process.env,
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
};
