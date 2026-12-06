import { afterEach, expect, test, vi } from 'vitest';
import type * as PodSpec from './pod-spec.ts';
import { preparationOptionsSchema } from '../../prepare.schema.ts';

const spec = vi.hoisted(() => vi.fn());
vi.mock('./pod-spec.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof PodSpec>()),
  preparationExecutionPod: spec,
}));

const { runOwnedPreparationPod } = await import('./run.ts');

const id = '11111111-1111-4111-8111-111111111111';
const image = `registry.example.test/malm/eval/runtime@sha256:${'c'.repeat(64)}`;

afterEach(() => {
  vi.clearAllMocks();
});

const preparation = () =>
  preparationOptionsSchema.parse({
    directory: `/var/lib/malm/work/${id}`,
    owner: {
      org_id: id,
      evaluation_id: id,
      execution_id: id,
      request_id: id,
      owner_epoch: 1,
      config_sha256: 'a'.repeat(64),
      input_sha256: 'b'.repeat(64),
    },
    resources: {
      concurrency: 1,
      cpu_millis: 1000,
      memory_mib: 3072,
      disk_mib: 8192,
      pids: 160,
      timeout_seconds: 1200,
      model_calls: 0,
      model_tokens: 0,
    },
  });

test('a bare --env cannot prove its source and refuses before the spec or a client', async () => {
  const client = vi.fn();
  await expect(
    runOwnedPreparationPod(
      preparation(),
      ['run', '--rm', '--env', 'MALM_MCP_URL', image, 'true'],
      { env: { MALM_MCP_URL: 'https://example.test' } },
      { client },
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_SECRET_ENV_UNSUPPORTED' });
  expect(spec).not.toHaveBeenCalled();
  expect(client).not.toHaveBeenCalled();
});

test('an HTTP MCP readiness check with auth keeps its credential bare and refuses', async () => {
  const client = vi.fn();
  await expect(
    runOwnedPreparationPod(
      preparation(),
      [
        'run',
        '--rm',
        '--env',
        'MALM_MCP_URL=https://example.test/mcp',
        '--env',
        'MALM_MCP_AUTH_HEADER=Authorization',
        '--env',
        'MALM_MCP_AUTH_VALUE',
        image,
        'node',
        '/opt/malm/mcp-readiness-check/inspect-http.mjs',
      ],
      { env: { MALM_MCP_AUTH_VALUE: 'Bearer secret' } },
      { client },
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_SECRET_ENV_UNSUPPORTED' });
  expect(spec).not.toHaveBeenCalled();
  expect(client).not.toHaveBeenCalled();
});

test('an explicit credential value refuses before the spec or a client', async () => {
  const client = vi.fn();
  await expect(
    runOwnedPreparationPod(
      preparation(),
      ['run', '--rm', '--env', 'MALM_MCP_AUTH_VALUE=secret', image, 'true'],
      {},
      { client },
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_SECRET_ENV_UNSUPPORTED' });
  expect(spec).not.toHaveBeenCalled();
  expect(client).not.toHaveBeenCalled();
});
