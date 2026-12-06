import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { parseJson } from '@malm/contracts';
import { expect, afterEach, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), writeFile: vi.fn() }));
const readinessModule = new URL('./mcp-readiness.ts', import.meta.url).href;
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('node:fs/promises', () => ({ writeFile: mocks.writeFile }));

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

const server = (
  options: {
    failure?: string;
    lateError?: string;
    rawStartupLine?: string;
    silent?: boolean;
    ignoreSigterm?: boolean;
    keepPipesOpen?: boolean;
    loadedAfterLists?: number;
  } = {},
) => {
  let lists = 0;
  const status: { exitCode: number | null; signalCode: string | null } = {
    exitCode: null,
    signalCode: null,
  };
  const child = Object.assign(new EventEmitter(), status, {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: Object.assign(new EventEmitter(), {
      destroy() {},
      write(line: string) {
        if (options.silent) {
          return;
        }
        if (options.rawStartupLine) {
          child.stdout.write(`${options.rawStartupLine}\n`);
          return;
        }
        const request = parseJson(line);
        expect.assert(
          request &&
            typeof request === 'object' &&
            'id' in request &&
            'method' in request &&
            typeof request['id'] === 'number' &&
            typeof request['method'] === 'string',
        );
        let result: unknown = {};
        if (request['method'] === 'mcpServerStatus/list') {
          lists += 1;
          const loaded = lists > (options.loadedAfterLists ?? 0);
          result = { data: [{ name: 'railway', tools: loaded ? { 'get-logs': {} } : {} }] };
        }
        queueMicrotask(() => {
          if (options.failure && request['method'] === 'thread/start') {
            child.stdout.write(
              JSON.stringify({
                method: 'mcpServer/startupStatus/updated',
                params: { name: 'railway', status: 'failed', error: options.failure },
              }) + '\n',
            );
          }
          child.stdout.write(JSON.stringify({ id: request['id'], result }) + '\n');
        });
      },
    }),
    kill: vi.fn((signal?: string) => {
      if (options.lateError && signal === 'SIGTERM') {
        const late = { id: 99, error: { code: -32000, message: options.lateError } };
        child.stdout.write(JSON.stringify(late) + '\n');
      }
      if (options.keepPipesOpen || (options.ignoreSigterm && signal === 'SIGTERM')) {
        return;
      }
      // Let buffered output reach the readiness reader before reporting closure.
      queueMicrotask(() => child.emit('close', null, signal ?? null));
    }),
  });
  mocks.spawn.mockReturnValue(child);
  return child;
};

const waitForSpawn = () =>
  vi.waitFor(() => {
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

test('readiness retains loaded tool names', async () => {
  server();
  await import(readinessModule);
  expect(mocks.writeFile.mock.calls).toStrictEqual([
    [
      '/logs/agent/codex-mcp-readiness.json',
      JSON.stringify({ status: 'ready', servers: [{ name: 'railway', tools: ['get-logs'] }] }) +
        '\n',
    ],
  ]);
});

test('readiness retains only an allowlisted server failure and never the payload', async () => {
  vi.stubEnv('RAILWAY_API_TOKEN', 'synthetic-secret');
  server({ failure: 'HTTP 429 Too Many Requests; token=synthetic-secret' });
  await expect(import(readinessModule)).rejects.toThrow(/Codex MCP tool discovery failed/);
  expect(mocks.writeFile.mock.calls).toStrictEqual([
    [
      '/logs/agent/codex-mcp-readiness.json',
      JSON.stringify({
        status: 'failed',
        reason: 'Codex MCP server startup failed (429 TOO MANY REQUESTS).',
      }) + '\n',
    ],
  ]);
});

test('a late app-server error after the final reply blocks readiness', async () => {
  server({ lateError: 'Upstream failed; token=synthetic-secret' });
  await expect(import(readinessModule)).rejects.toThrow(/Codex MCP tool discovery failed/);
  expect(mocks.writeFile.mock.calls).toStrictEqual([
    [
      '/logs/agent/codex-mcp-readiness.json',
      JSON.stringify({
        status: 'failed',
        reason: 'Codex MCP readiness request failed (code -32000).',
      }) + '\n',
    ],
  ]);
});

test('readiness waits for delayed tool discovery', async () => {
  server({ loadedAfterLists: 2 });
  vi.useFakeTimers();
  const importing = import(readinessModule);
  await waitForSpawn();
  await vi.advanceTimersByTimeAsync(1_000);
  await importing;
  expect(mocks.writeFile.mock.calls).toStrictEqual([
    [
      '/logs/agent/codex-mcp-readiness.json',
      JSON.stringify({ status: 'ready', servers: [{ name: 'railway', tools: ['get-logs'] }] }) +
        '\n',
    ],
  ]);
});

test('readiness fails bounded when tools never appear', async () => {
  server({ loadedAfterLists: Number.POSITIVE_INFINITY });
  vi.useFakeTimers();
  const importing = import(readinessModule);
  // eslint-disable-next-line vitest/valid-expect -- awaited below, after fake timers trigger the rejection
  const failed = expect(importing).rejects.toThrow(/Codex MCP tool discovery failed/);
  await waitForSpawn();
  await vi.advanceTimersByTimeAsync(60_000);
  await failed;
  expect(mocks.writeFile.mock.calls).toStrictEqual([
    [
      '/logs/agent/codex-mcp-readiness.json',
      JSON.stringify({
        status: 'failed',
        reason: 'Codex MCP tool discovery did not complete within 60 seconds.',
      }) + '\n',
    ],
  ]);
});

test('readiness fails controlled on a non-JSON startup line', async () => {
  server({ rawStartupLine: 'Starting MCP servers outside the protocol' });
  const importing = import(readinessModule);
  // eslint-disable-next-line vitest/valid-expect -- awaited below, after fake timers trigger the rejection
  const failed = expect(importing).rejects.toThrow(/Codex MCP tool discovery failed/);
  await failed;
  expect(mocks.writeFile.mock.calls).toStrictEqual([
    [
      '/logs/agent/codex-mcp-readiness.json',
      JSON.stringify({
        status: 'failed',
        reason: 'Codex emitted a non-JSON readiness line.',
      }) + '\n',
    ],
  ]);
});

test('interruption waits for child termination and escalates after the grace period', async () => {
  const child = server({ silent: true, ignoreSigterm: true });
  vi.useFakeTimers();
  const importing = import(readinessModule);
  let settled = false;
  void importing.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  // eslint-disable-next-line vitest/valid-expect -- awaited below, after fake timers trigger the rejection
  const failed = expect(importing).rejects.toThrow(/Codex MCP tool discovery failed/);
  await waitForSpawn();
  process.emit('SIGINT', 'SIGINT');
  await vi.advanceTimersByTimeAsync(0);
  expect(child.kill.mock.calls).toStrictEqual([['SIGTERM']]);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(5_000);
  await failed;
  expect(child.kill.mock.calls).toStrictEqual([['SIGTERM'], ['SIGKILL']]);
  expect(mocks.writeFile.mock.calls).toStrictEqual([
    [
      '/logs/agent/codex-mcp-readiness.json',
      JSON.stringify({
        status: 'failed',
        reason: 'Codex MCP readiness was interrupted.',
      }) + '\n',
    ],
  ]);
});

test('repeated interruption keeps handlers installed through bounded shutdown', async () => {
  const baseline = new Set(process.listeners('SIGINT'));
  const child = server({ silent: true, ignoreSigterm: true });
  vi.useFakeTimers();
  const importing = import(readinessModule);
  // eslint-disable-next-line vitest/valid-expect -- awaited below, after fake timers trigger the rejection
  const failed = expect(importing).rejects.toThrow(/Codex MCP tool discovery failed/);
  await waitForSpawn();
  const handler = process.listeners('SIGINT').find((listener) => !baseline.has(listener));
  expect.assert(handler);
  process.emit('SIGINT', 'SIGINT');
  await vi.advanceTimersByTimeAsync(0);
  expect(process.listeners('SIGINT')).toContain(handler);
  process.emit('SIGINT', 'SIGINT');
  await vi.advanceTimersByTimeAsync(2_500);
  expect(process.listeners('SIGINT')).toContain(handler);
  expect(child.kill.mock.calls).toStrictEqual([['SIGTERM']]);
  await vi.advanceTimersByTimeAsync(2_500);
  await failed;
  expect(child.kill.mock.calls).toStrictEqual([['SIGTERM'], ['SIGKILL']]);
  expect(process.listeners('SIGINT')).not.toContain(handler);
  expect(mocks.writeFile.mock.calls).toStrictEqual([
    [
      '/logs/agent/codex-mcp-readiness.json',
      JSON.stringify({
        status: 'failed',
        reason: 'Codex MCP readiness was interrupted.',
      }) + '\n',
    ],
  ]);
});

test('readiness fails if the child pipes do not close after escalation', async () => {
  const child = server({ keepPipesOpen: true });
  vi.useFakeTimers();
  const importing = import(readinessModule);
  // eslint-disable-next-line vitest/valid-expect -- awaited below, after fake timers trigger the rejection
  const failed = expect(importing).rejects.toThrow(/Codex MCP tool discovery failed/);
  await waitForSpawn();
  await vi.advanceTimersByTimeAsync(10_000);
  await failed;
  expect(child.kill.mock.calls).toStrictEqual([['SIGTERM'], ['SIGKILL']]);
  expect(mocks.writeFile.mock.calls).toStrictEqual([
    [
      '/logs/agent/codex-mcp-readiness.json',
      JSON.stringify({ status: 'failed', reason: 'Could not confirm Codex app-server shutdown.' }) +
        '\n',
    ],
  ]);
});

test('readiness rejects a nonzero app-server exit after discovery', async () => {
  const child = server({ keepPipesOpen: true });
  // eslint-disable-next-line vitest/valid-expect -- awaited below, after fake timers trigger the rejection
  const failed = expect(import(readinessModule)).rejects.toThrow(/Codex MCP tool discovery failed/);
  await vi.waitFor(() => {
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });
  child.emit('close', 1, null);
  await failed;
  expect(mocks.writeFile.mock.calls).toStrictEqual([
    [
      '/logs/agent/codex-mcp-readiness.json',
      JSON.stringify({ status: 'failed', reason: 'Codex exited during MCP readiness (1).' }) + '\n',
    ],
  ]);
});

test('interrupted discovery records when shutdown could not be confirmed', async () => {
  server({ silent: true, keepPipesOpen: true });
  vi.useFakeTimers();
  // eslint-disable-next-line vitest/valid-expect -- awaited below, after fake timers trigger the rejection
  const failed = expect(import(readinessModule)).rejects.toThrow(/Codex MCP tool discovery failed/);
  await waitForSpawn();
  process.emit('SIGINT', 'SIGINT');
  await vi.advanceTimersByTimeAsync(10_000);
  await failed;
  expect(mocks.writeFile.mock.calls).toStrictEqual([
    [
      '/logs/agent/codex-mcp-readiness.json',
      JSON.stringify({
        status: 'failed',
        reason: 'Codex MCP readiness was interrupted. Could not confirm Codex app-server shutdown.',
      }) + '\n',
    ],
  ]);
});
