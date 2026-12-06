import { afterEach, expect, test, vi } from 'vitest';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { previewSchema } from './evals/submission/submission.schema.ts';
import { accountIdentitySchema } from '@malm/contracts';
import { requestApiJson } from './client.ts';
import { readExecution } from './evals/execution/access.ts';
import { loadEvidence } from './evals/results/context.ts';

afterEach(() => vi.unstubAllEnvs());
const withResponse = async (
  body: string,
  work: (origin: string) => Promise<void>,
  observe?: (headers: IncomingHttpHeaders) => void,
) => {
  const server = createServer((request, response) => {
    observe?.(request.headers);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    expect.assert(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${String(address.port)}`;
    await work(origin);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      }),
    );
  }
};

test.each(['{"private":"secret-value"}', 'secret-value invalid JSON'])(
  'an incompatible or malformed successful response reports the contract problem without leaking its body',
  async (body) => {
    vi.stubEnv('MALM_TRACEPARENT', undefined);
    await withResponse(body, async (origin) => {
      const error = await requestApiJson(origin, 'fixture-only-key', '/v1/preview', previewSchema, {
        method: 'POST',
        json: {},
      }).catch((value: unknown) => value);
      expect(error).toMatchObject({
        code: 'API_RESPONSE_INVALID',
        message: 'The API response does not match this CLI’s required format.',
        retryable: false,
        details: { origin, path: '/v1/preview', method: 'POST' },
      });
      expect(JSON.stringify(error)).not.toContain('secret-value');
    });
  },
);

test('a matching successful response retains its validated contract', async () => {
  vi.stubEnv('MALM_TRACEPARENT', undefined);
  const identity = {
    actor: { kind: 'api-key', id: 'fixture' },
    organization: {
      id: '20000000-0000-4000-8000-000000000001',
      name: 'Fixture',
      status: 'active',
    },
  };
  await withResponse(JSON.stringify(identity), async (origin) => {
    expect(
      await requestApiJson(origin, 'fixture-only-key', '/v1/me', accountIdentitySchema),
    ).toStrictEqual(identity);
  });
});

test('execution reads opt into wait and status views independently', async () => {
  vi.stubEnv('MALM_TRACEPARENT', undefined);
  const wait: (string | undefined)[] = [];
  const status: (string | undefined)[] = [];
  await withResponse(
    '{}',
    async (origin) => {
      const account = {
        profile: 'default',
        origin,
        key: 'fixture-only-key',
        identity: accountIdentitySchema.parse({
          actor: { kind: 'api-key', id: 'fixture' },
          organization: {
            id: '20000000-0000-4000-8000-000000000001',
            name: 'Fixture',
            status: 'active',
          },
        }),
      };
      const ids = {
        evaluation: '20000000-0000-4000-8000-000000000002',
        execution: '20000000-0000-4000-8000-000000000003',
      };
      for (const options of [
        {},
        { captureWait: true },
        { captureStatus: true },
        { captureWait: true, captureStatus: true },
      ]) {
        await expect(readExecution(account, ids, undefined, options)).rejects.toMatchObject({
          code: 'API_RESPONSE_INVALID',
        });
      }
      expect(wait).toStrictEqual([undefined, '1', undefined, '1']);
      expect(status).toStrictEqual([undefined, undefined, '1', '1']);
    },
    (headers) => {
      wait.push(
        typeof headers['malm-execution-wait'] === 'string'
          ? headers['malm-execution-wait']
          : undefined,
      );
      status.push(
        typeof headers['malm-execution-status'] === 'string'
          ? headers['malm-execution-status']
          : undefined,
      );
    },
  );
});

test('result evidence reads the execution through the capture status view that carries stop proof', async () => {
  vi.stubEnv('MALM_TRACEPARENT', undefined);
  vi.stubEnv('MALM_API_KEY', 'fixture-only-key');
  const status: (string | undefined)[] = [];
  const identity = {
    actor: { kind: 'api-key', id: 'fixture' },
    organization: {
      id: '20000000-0000-4000-8000-000000000001',
      name: 'Fixture',
      status: 'active',
    },
  };
  await withResponse(
    JSON.stringify(identity),
    async (origin) => {
      await expect(
        loadEvidence(
          { profile: 'default', apiOrigin: origin, allowLoopbackHttp: true },
          {
            evaluation: '20000000-0000-4000-8000-000000000002',
            execution: '20000000-0000-4000-8000-000000000003',
          },
          AbortSignal.timeout(5000),
        ),
      ).rejects.toMatchObject({ code: 'API_RESPONSE_INVALID' });
    },
    (headers) => {
      status.push(
        typeof headers['malm-execution-status'] === 'string'
          ? headers['malm-execution-status']
          : undefined,
      );
    },
  );
  // The identity read carries no view; the execution read asks for the capture status view.
  expect(status).toStrictEqual([undefined, '1']);
});
