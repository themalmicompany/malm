import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { jsonObjectSchema, parseJson } from '@malm/contracts';
import { savedRequestHash } from '@malm/eval-contracts';
import { savedActionReceiptSchema } from './saved.schema.ts';

test('saved action --resume replays the same request and receipt after 408 then 429', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-saved-retry-'));
  const org = '20000000-0000-4000-8000-000000000001';
  const evaluation = '20000000-0000-4000-8000-000000000002';
  const execution = '20000000-0000-4000-8000-000000000003';
  const requestId = '20000000-0000-4000-8000-000000000004';
  const bodies: string[] = [];
  let attempts = 0;
  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/v1/me') {
        response.end(
          JSON.stringify({
            actor: { kind: 'api-key', id: 'fixture' },
            organization: {
              id: org,
              name: 'Fixture',
              status: 'active',
            },
          }),
        );
        return;
      }
      if (
        request.method === 'POST' &&
        request.url === `/v1/orgs/${org}/executions/${execution}/rerun`
      ) {
        let body = '';
        for await (const chunk of request) {
          body += String(chunk);
        }
        bodies.push(body);
        attempts++;
        const uncertain = attempts === 1;
        response.statusCode = uncertain ? 408 : 429;
        response.end(
          JSON.stringify({
            error: {
              code: uncertain ? 'REQUEST_TIMEOUT' : 'RATE_LIMITED',
              message: uncertain ? 'The request timed out.' : 'Too many requests.',
              retryable: true,
              request_id: `correlation-${String(attempts)}`,
              hint: uncertain ? 'Read the current state.' : 'Wait before retrying.',
            },
          }),
        );
        return;
      }
      response.statusCode = 404;
      response.end();
    })().catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : new Error('Saved retry fixture failed.'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    expect.assert(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${String(address.port)}`;
    const request = {
      request_id: requestId,
      expected_revision: 1,
      baseline_sha256: 'a'.repeat(64),
      trials: [{ trial_id: 'scenario-1-coding-agent-0-repeat-1', attempt: 1 }],
    };
    const receipt = savedActionReceiptSchema.parse({
      schema_version: 1,
      action: 'rerun',
      origin,
      profile: 'default',
      organization_id: org,
      evaluation_id: evaluation,
      execution_id: execution,
      request,
      request_sha256: savedRequestHash(
        'rerun',
        { orgId: org, evaluationId: evaluation, executionId: execution },
        request,
      ),
      created_at: '2026-11-24T10:00:00.000Z',
    });
    const receiptPath = join(root, 'rerun-receipt.json');
    await writeFile(receiptPath, JSON.stringify(receipt), { mode: 0o600 });
    const originalReceipt = await readFile(receiptPath, 'utf8');
    const invoke = () =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          [
            'apps/cli/dist/index.js',
            '--json',
            '--allow-loopback-http',
            '--api-origin',
            origin,
            'execution',
            'rerun',
            '--evaluation',
            evaluation,
            '--execution',
            execution,
            '--resume',
            receiptPath,
          ],
          {
            env: {
              ...process.env,
              MALM_API_KEY: 'fixture-only-api-key',
              MALM_HOME: join(root, 'home'),
            },
            timeout: 20000,
            maxBuffer: 1024 ** 2,
          },
          (error, stdout, stderr) => {
            resolve({
              code: typeof error?.code === 'number' ? error.code : error ? 1 : 0,
              stdout,
              stderr,
            });
          },
        );
      });

    const uncertain = await invoke();
    expect({ code: uncertain.code, stderr: uncertain.stderr }).toStrictEqual({
      code: 1,
      stderr: '',
    });
    expect(jsonObjectSchema.parse(parseJson(uncertain.stdout))).toStrictEqual({
      schema_version: '2.0.0',
      ok: false,
      error: {
        code: 'RERUN_UNCERTAIN',
        message: 'The API may have accepted rerun. Do not create a replacement request.',
        retryable: true,
        hint: 'Resume the same request with execution rerun using the same IDs and --resume <receipt_path>. A retired request must be read as history.',
        details: {
          request_id: requestId,
          receipt_path: receiptPath,
          outcome_uncertain: true,
          status: 408,
          api_error: {
            code: 'REQUEST_TIMEOUT',
            message: 'The request timed out.',
            hint: 'Read the current state.',
            status: 408,
            request_id: 'correlation-1',
          },
        },
      },
    });
    expect(await readFile(receiptPath, 'utf8')).toBe(originalReceipt);

    const rejected = await invoke();
    expect({ code: rejected.code, stderr: rejected.stderr }).toStrictEqual({
      code: 1,
      stderr: '',
    });
    expect(jsonObjectSchema.parse(parseJson(rejected.stdout))).toStrictEqual({
      schema_version: '2.0.0',
      ok: false,
      error: {
        code: 'RERUN_REJECTED',
        message: 'The API rejected rerun.',
        retryable: true,
        hint: 'Resume the same request with execution rerun using the same IDs and --resume <receipt_path>. A retired request must be read as history.',
        details: {
          request_id: requestId,
          receipt_path: receiptPath,
          outcome_uncertain: false,
          status: 429,
          api_error: {
            code: 'RATE_LIMITED',
            message: 'Too many requests.',
            hint: 'Wait before retrying.',
            status: 429,
            request_id: 'correlation-2',
          },
        },
      },
    });
    expect(await readFile(receiptPath, 'utf8')).toBe(originalReceipt);
    const [firstBody, secondBody] = bodies;
    expect.assert(firstBody !== undefined);
    expect(secondBody).toBe(firstBody);
    expect(jsonObjectSchema.parse(parseJson(firstBody))).toStrictEqual(request);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      }),
    );
    await rm(root, { recursive: true, force: true });
  }
});
