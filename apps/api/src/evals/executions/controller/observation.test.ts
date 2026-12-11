import { randomUUID } from 'node:crypto';
import { controllerConfig } from './config.fixture.ts';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type * as DestinationModule from '@malm/http-client/public-destination';
import type * as StateModule from './state.ts';
import { afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { parseJson } from '@malm/contracts';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_QUERY_VERSION,
  MTEST_PROJECT,
  MTEST_TEAM,
  linearObservationReceiptSchema,
  linearObservationRequestSchema,
  type LinearObservationRequest,
} from '@malm/eval-contracts';
import type { executionControllerConfigSchema } from './config.schema.ts';
import { controllerFactSchema } from './config.schema.ts';
import {
  observationReceiptPath,
  observationRequestPath,
  readLinearObservationReceipt,
  saveLinearObservationReceipt,
} from './observation.ts';
import { observeLinearIssue } from './observation-read.ts';
import { linearObservationExitSchema } from './observation.schema.ts';
const store = vi.hoisted(() => ({ facts: new Map<string, string>() }));
const host = vi.hoisted(
  (): {
    pinnedControllerRuntime: Mock<(...args: unknown[]) => Promise<unknown>>;
    retainedControllerRuntime: Mock<(...args: unknown[]) => Promise<unknown>>;
    runBoundedChild: Mock<
      (
        config: unknown,
        input: {
          entry: string;
          unit: string;
          directory: string;
          invocation: { address: string; read_token: string; issue_id: string };
        },
      ) => Promise<{ code: number | null; stdout: string; stderr: string }>
    >;
    resolvePublicDestination: Mock<
      (url: URL, signal: AbortSignal, protectedAddresses?: readonly string[]) => Promise<unknown>
    >;
  } => ({
    pinnedControllerRuntime: vi.fn(),
    retainedControllerRuntime: vi.fn(),
    runBoundedChild: vi.fn(),
    resolvePublicDestination: vi.fn(),
  }),
);

vi.mock('./state.ts', () => ({
  saveControllerFact: (path: string, value: object) => {
    const text = JSON.stringify(value);
    const existing = store.facts.get(path);
    if (existing !== undefined && existing !== text) {
      throw new Error('Controller fact conflicts with its original durable value.');
    }
    store.facts.set(path, text);
    return Promise.resolve();
  },
  readControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = store.facts.get(path);
    if (text === undefined) {
      return Promise.reject(new Error('No controller fact was stored at that path.'));
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
  optionalControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = store.facts.get(path);
    if (text === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
}));
vi.mock('./release.ts', () => ({
  pinnedControllerRuntime: host.pinnedControllerRuntime,
  retainedControllerRuntime: host.retainedControllerRuntime,
}));
vi.mock('./runtime/child.ts', () => ({ runBoundedChild: host.runBoundedChild }));
vi.mock('@malm/http-client/public-destination', () => ({
  resolvePublicDestination: host.resolvePublicDestination,
}));

const issueId = '08b9022e-c2a9-4777-9673-02fd3179ca57';
const token = 'fixture-linear-read-token-0123456789';
const source = 'c'.repeat(64);
const configSha = 'd'.repeat(64);
const artifact = 'a'.repeat(64);
const address = '1.1.1.1';
const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-coding-agent-0-repeat-0',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
};
const observedIssue: {
  id: string;
  identifier: string;
  title: string;
  description: string;
  priority: number;
  archivedAt: null;
  createdAt: string;
  updatedAt: string;
  state: { id: string; name: string; type: string };
  assignee: null;
  team: { id: string; key: string };
  project: { id: string; name: string };
  labels: Array<{ id: string; name: string }>;
} = {
  id: issueId,
  identifier: 'MTEST-1',
  title: 'Synthetic MTEST-1',
  description: 'Synthetic guarded MTEST verification issue.',
  priority: 2,
  archivedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  state: {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'In Progress',
    type: 'started',
  },
  assignee: null,
  team: { id: MTEST_TEAM.id, key: MTEST_TEAM.key },
  project: { id: MTEST_PROJECT.id, name: MTEST_PROJECT.name },
  labels: [{ id: '44444444-4444-4444-8444-444444444444', name: 'fixture' }],
};

const reply = (overrides: { observed_at?: string; issue?: typeof observedIssue } = {}) => ({
  protocol: 'linear_mtest_snapshot_v1',
  query_version: MTEST_LINEAR_QUERY_VERSION,
  document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
  observed_at: overrides.observed_at ?? new Date().toISOString(),
  issue: overrides.issue ?? observedIssue,
});

let stateDirectory: string;
let config: ReturnType<typeof executionControllerConfigSchema.parse>;
let attemptDirectory: string;

const configFor = (directory: string) =>
  controllerConfig({
    CONTROLLER_STATE_DIRECTORY: directory,
    CONTROLLER_RUNTIME_SHA256: artifact,
  });

const runtimeFor = (value: typeof config, hasInspector = true) => ({
  runtime: value,
  manifest: {
    node: '22.23.5' as const,
    files: hasInspector ? { 'dist/linear-inspector.js': { sha256: 'b'.repeat(64), bytes: 1 } } : {},
  },
});

const requestFor = (overrides: Partial<LinearObservationRequest> = {}): LinearObservationRequest =>
  linearObservationRequestSchema.parse({
    protocol: 'linear_mtest_inspection_request_v2',
    phase: 'before',
    generation: 1,
    scope,
    identity: randomUUID(),
    issue_id: issueId,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    ...overrides,
  });

const stopBinding = (overrides: { stopped_at?: string } = {}) => ({
  capture_sha256: 'e'.repeat(64),
  stop_proof_sha256: 'f'.repeat(64),
  pod_identity_sha256: '1'.repeat(64),
  release_acknowledgement_sha256: 'e'.repeat(64),
  stopped_at: overrides.stopped_at ?? new Date(Date.now() - 1000).toISOString(),
  released_at: new Date().toISOString(),
});

const observe = (
  overrides: {
    request?: Partial<LinearObservationRequest>;
    binding?: ReturnType<typeof stopBinding>;
  } = {},
) =>
  observeLinearIssue(
    config,
    {
      directory: attemptDirectory,
      request: requestFor(overrides.request),
      credential: token,
      ...(overrides.binding ? { binding: overrides.binding } : {}),
    },
    new AbortController().signal,
  );

const receiptFacts = () =>
  [...store.facts].filter(([path]) =>
    /\/observation-(?:before|after)-[12]-[0-9a-f-]{36}\.json$/u.test(path),
  );

const fact = (part: string) => {
  const entry = [...store.facts].find(([path]) => path.includes(part));
  return entry?.[1];
};

beforeEach(async () => {
  vi.clearAllMocks();
  store.facts.clear();
  stateDirectory = await mkdtemp('/tmp/malm-obs-');
  config = configFor(stateDirectory);
  attemptDirectory = join(stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
  host.resolvePublicDestination.mockResolvedValue({ address, family: 4 });
  host.retainedControllerRuntime.mockResolvedValue(config);
  host.pinnedControllerRuntime.mockResolvedValue(runtimeFor(config));
  host.runBoundedChild.mockImplementation(() =>
    Promise.resolve({ code: 0, stdout: JSON.stringify(reply()), stderr: '' }),
  );
});

afterEach(async () => {
  await rm(stateDirectory, { recursive: true, force: true });
});

test('the destination is resolved once as the pinned public IPv4 endpoint', async () => {
  await observe();

  expect(host.resolvePublicDestination.mock.calls).toHaveLength(1);
  const call = host.resolvePublicDestination.mock.calls[0];
  if (!call) {
    throw new Error('The destination was not resolved.');
  }
  const [url, , protectedAddresses] = call;
  expect(url.href).toBe('https://api.linear.app/graphql');
  expect(protectedAddresses).toStrictEqual(config.CONTROLLER_PROTECTED_ADDRESSES);
});

test('the destination helper rejects unsafe addresses', async () => {
  const actual = await vi.importActual<typeof DestinationModule>(
    '@malm/http-client/public-destination',
  );
  const signal = new AbortController().signal;

  await expect(actual.resolvePublicDestination(new URL('http://1.1.1.1'), signal)).rejects.toThrow(
    'Outbound HTTPS URL is not permitted.',
  );
  await expect(
    actual.resolvePublicDestination(new URL('https://10.0.0.1'), signal),
  ).rejects.toThrow('Outbound HTTPS destination is not permitted.');
  await expect(
    actual.resolvePublicDestination(new URL('https://127.0.0.1'), signal),
  ).rejects.toThrow('Outbound HTTPS destination is not permitted.');
  await expect(
    actual.resolvePublicDestination(new URL('https://1.1.1.1'), signal, [address]),
  ).rejects.toThrow('Outbound HTTPS destination is not permitted.');
  await expect(
    actual.resolvePublicDestination(new URL('https://1.1.1.1'), signal),
  ).resolves.toStrictEqual({ address, family: 4 });
});

test('a missing credential fails without a child, request or receipt', async () => {
  await expect(
    observeLinearIssue(
      config,
      { directory: attemptDirectory, request: requestFor(), credential: '' },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
  expect(host.resolvePublicDestination).not.toHaveBeenCalled();
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  expect(store.facts.size).toBe(0);
});

test('a denied or IPv6 destination fails before a request or child starts', async () => {
  host.resolvePublicDestination.mockRejectedValue(new Error('denied'));
  await expect(observe()).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_DESTINATION' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();

  host.resolvePublicDestination.mockResolvedValue({ address: '2001:db8::1', family: 6 });
  await expect(observe()).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_DESTINATION' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  expect(receiptFacts()).toHaveLength(0);
});

test('the request is durable before the child starts', async () => {
  const request = requestFor();
  host.runBoundedChild.mockImplementation(() => {
    const text = store.facts.get(observationRequestPath(attemptDirectory, 'before', 1));
    expect(text).toBeDefined();
    expect(linearObservationRequestSchema.parse(parseJson(text ?? ''))).toStrictEqual(request);
    return Promise.resolve({ code: 0, stdout: JSON.stringify(reply()), stderr: '' });
  });

  await observeLinearIssue(
    config,
    { directory: attemptDirectory, request, credential: token },
    new AbortController().signal,
  );
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
});

const expectInspectorInput = (request: LinearObservationRequest) => {
  const input = host.runBoundedChild.mock.calls[0]?.[1];
  expect(input?.entry).toBe('linear-inspector.js');
  expect(input?.unit).toBe('malm-observe-' + request.identity.replaceAll('-', ''));
  expect(input?.directory.startsWith(attemptDirectory + '/')).toBe(true);
  expect(input?.directory).not.toBe(attemptDirectory);
  expect(input?.invocation).toMatchObject({ address, read_token: token });
  expect(JSON.stringify(input?.invocation).split(token)).toHaveLength(2);
};

test('the child receives the token once and the persisted facts never contain it', async () => {
  const request = requestFor();
  const receipt = await observeLinearIssue(
    config,
    { directory: attemptDirectory, request, credential: token },
    new AbortController().signal,
  );

  expectInspectorInput(request);
  for (const [path, text] of store.facts) {
    expect(path).not.toContain(token);
    expect(text).not.toContain(token);
  }
  expect(receipt).toMatchObject({
    protocol: 'linear_mtest_observation_v2',
    phase: 'before',
    scope,
    issue_id: issueId,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
    destination: 'https://api.linear.app/graphql',
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    issue: observedIssue,
  });
  expect(
    await readLinearObservationReceipt(attemptDirectory, {
      phase: 'before',
      generation: 1,
      identity: receipt.identity,
    }),
  ).toStrictEqual(receipt);
});

test('a release without the sealed entry fails clearly', async () => {
  host.pinnedControllerRuntime.mockResolvedValue(runtimeFor(config, false));

  await expect(observe()).rejects.toThrow('no sealed Linear inspector entry');
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('the retained release must match the pinned request artifact', async () => {
  host.retainedControllerRuntime.mockResolvedValue({
    ...config,
    CONTROLLER_RUNTIME_SHA256: '9'.repeat(64),
  });

  await expect(observe()).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CONFLICT' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('a wrong issue, team, project or malformed reply writes no receipt', async () => {
  const cases = [
    { stdout: JSON.stringify(reply({ issue: { ...observedIssue, id: randomUUID() } })) },
    {
      stdout: JSON.stringify(
        reply({ issue: { ...observedIssue, team: { id: MTEST_TEAM.id, key: 'OTHER' } } }),
      ),
    },
    {
      stdout: JSON.stringify(
        reply({
          issue: {
            ...observedIssue,
            project: { id: '00000000-0000-4000-8000-000000000002', name: 'Other project' },
          },
        }),
      ),
    },
  ];
  for (const { stdout } of cases) {
    store.facts.clear();
    host.runBoundedChild.mockResolvedValue({ code: 0, stdout, stderr: '' });
    await expect(observe()).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_GRAPHQL' });
    expect(receiptFacts()).toHaveLength(0);
  }

  store.facts.clear();
  host.runBoundedChild.mockResolvedValue({ code: 0, stdout: 'not json', stderr: '' });
  await expect(observe()).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_TRANSPORT' });
  expect(receiptFacts()).toHaveLength(0);
});

test('a child refusal propagates its stable code and writes no receipt', async () => {
  host.runBoundedChild.mockResolvedValue({
    code: 1,
    stdout: '',
    stderr: JSON.stringify({ error: 'LINEAR_OBSERVATION_AUTH' }) + '\n',
  });

  await expect(observe()).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_AUTH' });
  expect(receiptFacts()).toHaveLength(0);
});

test('an observed time outside the allowed skew fails', async () => {
  host.runBoundedChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(reply({ observed_at: '2000-01-01T00:00:00.000Z' })),
    stderr: '',
  });

  await expect(observe()).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CONFLICT' });
  expect(receiptFacts()).toHaveLength(0);
});

test('a receipt is written once and conflicts are refused', async () => {
  const request = requestFor();
  const receipt = await observeLinearIssue(
    config,
    { directory: attemptDirectory, request, credential: token },
    new AbortController().signal,
  );
  const path = observationReceiptPath(attemptDirectory, {
    phase: 'before',
    generation: 1,
    identity: receipt.identity,
  });
  const text = store.facts.get(path);
  if (text === undefined) {
    throw new Error('No receipt was written.');
  }
  expect(linearObservationReceiptSchema.parse(parseJson(text))).toStrictEqual(receipt);

  await expect(
    saveLinearObservationReceipt(attemptDirectory, {
      ...receipt,
      committed_at: new Date(Date.now() + 1000).toISOString(),
    }),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CONFLICT' });
  expect(store.facts.get(path)).toBe(text);

  const nextIdentity = randomUUID();
  await expect(
    saveLinearObservationReceipt(attemptDirectory, { ...receipt, identity: nextIdentity }),
  ).resolves.toBeUndefined();
  expect(store.facts.get(path)).toBe(text);
  expect(receiptFacts()).toHaveLength(2);
  expect(
    await readLinearObservationReceipt(attemptDirectory, {
      phase: 'before',
      generation: 1,
      identity: nextIdentity,
    }),
  ).toStrictEqual({ ...receipt, identity: nextIdentity });
});

test('the final receipt binds the committed stop and release', async () => {
  host.runBoundedChild.mockImplementation(() =>
    Promise.resolve({ code: 0, stdout: JSON.stringify(reply()), stderr: '' }),
  );
  const binding = stopBinding();
  const receipt = await observe({
    request: { phase: 'after' },
    binding,
  });

  expect(receipt.phase).toBe('after');
  expect(receipt).toMatchObject({
    capture_sha256: binding.capture_sha256,
    stop_proof_sha256: binding.stop_proof_sha256,
    pod_identity_sha256: binding.pod_identity_sha256,
    release_acknowledgement_sha256: binding.release_acknowledgement_sha256,
    stopped_at: binding.stopped_at,
    released_at: binding.released_at,
  });
});

test('a final read before the committed stop is refused', async () => {
  const binding = stopBinding({ stopped_at: new Date(Date.now() + 30_000).toISOString() });

  await expect(observe({ request: { phase: 'after' }, binding })).rejects.toMatchObject({
    code: 'LINEAR_OBSERVATION_CONFLICT',
  });
  expect(receiptFacts()).toHaveLength(0);
});

test('a final read without its stop binding is refused', async () => {
  await expect(observe({ request: { phase: 'after' } })).rejects.toMatchObject({
    code: 'LINEAR_OBSERVATION_CONFLICT',
  });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('an agent-authored receipt file is refused by the controller-fact reader', async () => {
  const actual = await vi.importActual<typeof StateModule>('./state.ts');
  await mkdir(attemptDirectory, { recursive: true });
  const path = observationReceiptPath(attemptDirectory, {
    phase: 'before',
    generation: 1,
    identity: randomUUID(),
  });
  await writeFile(path, JSON.stringify({ protocol: 'linear_mtest_observation_v2' }), {
    mode: 0o666,
  });
  await chmod(path, 0o666);

  // Root-only note: a non-root runner fails the ownership check before the mode
  // check. The writable-mode branch is only reachable for a root-owned file and
  // is verified on the controller host, not in this unit test.
  await expect(actual.readControllerFact(path, controllerFactSchema)).rejects.toThrow(
    'Controller fact is unowned or writable.',
  );
});

test('the diagnostic fact redacts the token from child stderr', async () => {
  host.runBoundedChild.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(reply()),
    stderr: `unexpected ${token}\n`,
  });

  await observe();

  const text = fact('observation-exit-');
  if (!text) {
    throw new Error('No exit diagnostic was written.');
  }
  expect(linearObservationExitSchema.parse(parseJson(text)).stderr).toBe('unexpected [REDACTED]\n');
  expect(JSON.stringify([...store.facts.values()])).not.toContain(token);
});
