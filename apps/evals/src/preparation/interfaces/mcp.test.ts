import { evalConfigSchema, preparedEvalRuntimeSchema } from '@malm/eval-contracts';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { parseContainerArguments } from '../docker/containers/arguments.ts';
import {
  assertPreparationPodEnvironment,
  preparationExecutionPod,
} from '../docker/pods/pod-spec.ts';
import { preparationOptionsSchema } from '../prepare.schema.ts';
import { preparationPodRunnerEnvironment } from '../pod-mode.ts';

const captured = vi.hoisted(() =>
  vi.fn<
    (args: readonly string[], options?: unknown) => Promise<{ stdout: string; stderr: string }>
  >(),
);
vi.mock('../docker/runner.ts', () => ({ executePreparationDocker: captured }));
const { inspectHttpMcp, inspectStdioCandidate, mcpUrlArgument } = await import('./mcp.ts');

const id = '11111111-1111-4111-8111-111111111111';
const runtime = preparedEvalRuntimeSchema.parse({
  kind: 'docker',
  image: `registry.example.test/malm/eval/runtime@sha256:${'c'.repeat(64)}`,
  image_id: `sha256:${'a'.repeat(64)}`,
  platform: 'linux/amd64',
  agent_installations: ['codex'],
  working_directory: '/workspace',
});
const preparation = preparationOptionsSchema.parse({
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
const owner = {
  name: `preparation-${'b'.repeat(32)}`,
  uid: '99999999-9999-4999-8999-999999999999',
};
const computeImage = `registry.example.test/malm/eval/compute@sha256:${'d'.repeat(64)}`;

const argsOf = () => {
  const call = captured.mock.calls.at(-1);
  if (!call) {
    throw new Error('No Docker execution was captured.');
  }
  return call[0];
};

const podFor = (args: readonly string[], environment: Record<string, string> = {}) => {
  const parsed = parseContainerArguments(args, { env: environment });
  assertPreparationPodEnvironment(parsed);
  return preparationExecutionPod({
    preparation,
    namespace: 'malm-preparation',
    owner,
    operation: '22222222-2222-4222-8222-222222222222',
    create: '33333333-3333-4333-8333-333333333333',
    maxBuffer: 1024 ** 2,
    computeImage,
    parsed,
  });
};

beforeEach(() => {
  vi.stubEnv(preparationPodRunnerEnvironment, 'host');
  captured.mockReset();
  captured.mockResolvedValue({ stdout: JSON.stringify({ tools: [] }), stderr: '' });
});

afterEach(() => vi.unstubAllEnvs());

const stdioConfig = (env: Record<string, unknown> = {}) =>
  evalConfigSchema.parse({
    name: 'MCP stdio test',
    evaluation_id: 'mcp-stdio-test',
    company: {
      id: 'inventory',
      name: 'Inventory, Inc.',
      product: { id: 'inventory-mcp', name: 'Inventory MCP' },
    },
    source: { kind: 'npm', package: 'inventory-mcp', version: '1.0.0' },
    interface: {
      kind: 'mcp-stdio',
      server_name: 'inventory',
      command: 'inventory-mcp',
    },
    agents: [
      {
        kind: 'codex',
        model: 'model-a',
        auth: { kind: 'api-key', key_env: 'FIRST_KEY' },
      },
    ],
    env: {
      FIRST_KEY: { kind: 'env', from_env: 'FIRST_KEY' },
      ...env,
    },
    settings: { repetitions: 1, concurrency: 1 },
    scenarios: [
      {
        id: 'scenario-1',
        prompt: 'List items.',
        requirements: [
          { id: 'output', kind: 'file', path: '/workspace/result', expect: { exists: true } },
        ],
      },
    ],
  });

const deferred = {
  kind: 'mcp',
  tools: [],
  discovery: 'deferred',
  discovery_reason: 'pod-credential-boundary',
};
const run = ['run', '--rm', '--platform', runtime.platform];
const httpCommand = [runtime.image, 'node', '/opt/malm/mcp-readiness-check/inspect-http.mjs'];

test('an HTTP MCP check without auth passes its URL explicitly and builds a pod spec', async () => {
  const tools = await inspectHttpMcp({ runtime, url: 'https://example.test/mcp' });
  expect(tools).toStrictEqual([]);
  const args = argsOf();
  expect(args).toContain('MALM_MCP_URL=https://example.test/mcp');
  expect(args).not.toContain('MALM_MCP_URL');
  expect(podFor(args)).toMatchObject({
    spec: { containers: [{ name: 'run' }] },
  });
});

test('an HTTP MCP check with auth keeps its credential bare and refuses to build', async () => {
  await inspectHttpMcp({
    runtime,
    url: 'https://example.test/mcp',
    auth: { header: 'Authorization', value: 'Bearer secret' },
  });
  const args = argsOf();
  expect(args).toContain('MALM_MCP_URL=https://example.test/mcp');
  expect(args).toContain('MALM_MCP_AUTH_HEADER=Authorization');
  expect(args).toContain('MALM_MCP_AUTH_VALUE');
  expect(() => podFor(args, { MALM_MCP_AUTH_VALUE: 'Bearer secret' })).toThrow(
    /PREPARATION_POD_SECRET_ENV_UNSUPPORTED/u,
  );
});

test('a stdio MCP check leaves a host reference bare', async () => {
  const config = stdioConfig({ HOST_REFERENCE: { kind: 'env', from_env: 'HOST_VALUE' } });
  await inspectStdioCandidate(config, runtime, {
    FIRST_KEY: 'model-key',
    HOST_VALUE: 'from-host',
  });
  const args = argsOf();
  expect(args).toContain('HOST_REFERENCE');
  expect(args).not.toContain('HOST_REFERENCE=from-host');
  expect(() => podFor(args, { HOST_REFERENCE: 'from-host' })).toThrow(
    /PREPARATION_POD_SECRET_ENV_UNSUPPORTED/u,
  );
});

test('pod stdio defers without resolving a host reference', async () => {
  vi.stubEnv(preparationPodRunnerEnvironment, 'pod');
  const result = await inspectStdioCandidate(
    stdioConfig({ HOST_REFERENCE: { kind: 'env', from_env: 'HOST_VALUE' } }),
    runtime,
    {},
  );
  expect(captured.mock.calls.length).toBe(0);
  expect(result).toStrictEqual(deferred);
});

test.each([
  ['userinfo', 'https://user:token@example.test/mcp'],
  ['a query string', 'https://example.test/mcp?key=secret'],
  ['userinfo and a query string', 'https://user:token@example.test/mcp?key=secret'],
])('pod HTTP defers %s before invoking the runner', async (_label, url) => {
  vi.stubEnv(preparationPodRunnerEnvironment, 'pod');
  const result = await inspectHttpMcp({ runtime, url });
  expect(captured.mock.calls.length).toBe(0);
  expect(result).toStrictEqual(deferred);
});

test.each(['', 'Bearer secret'])(
  'pod HTTP defers an auth header before invoking the runner (value: %j)',
  async (value) => {
    vi.stubEnv(preparationPodRunnerEnvironment, 'pod');
    const result = await inspectHttpMcp({
      runtime,
      url: 'https://example.test/mcp',
      auth: { header: 'Authorization', value },
    });
    expect(captured.mock.calls.length).toBe(0);
    expect(result).toStrictEqual(deferred);
  },
);

test('pod HTTP probes a URL with only a fragment', async () => {
  vi.stubEnv(preparationPodRunnerEnvironment, 'pod');
  const url = 'https://example.test/mcp#fragment';
  expect(await inspectHttpMcp({ runtime, url })).toStrictEqual([]);
  expect(argsOf()).toStrictEqual([...run, '--env', `MALM_MCP_URL=${url}`, ...httpCommand]);
  expect(podFor(argsOf())).toMatchObject({ spec: { containers: [{ name: 'run' }] } });
});

test('a plain MCP URL is explicit; one that may carry a credential stays bare', () => {
  expect(
    [
      'https://example.test/mcp',
      'https://user:token@example.test/mcp',
      'https://example.test/mcp?key=secret',
    ].map(mcpUrlArgument),
  ).toStrictEqual(['MALM_MCP_URL=https://example.test/mcp', 'MALM_MCP_URL', 'MALM_MCP_URL']);
});
