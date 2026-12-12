import { describe, expect, test } from 'vitest';
import { composeLogService, serverLogs } from '../../apps/cli/src/server/compose/logs.ts';
import { composeStatus } from '../../apps/cli/src/server/compose/status.ts';
import { composeStatusView } from '../../apps/cli/src/server/compose/status-output.ts';
import { writeServerState } from '../../apps/cli/src/server/state.ts';
import { composeService, runner, useComposeEnvironment } from './compose.fixture.ts';

useComposeEnvironment();

const record = () =>
  writeServerState({
    schema_version: 2,
    runtime: 'compose',
    status: 'ready',
    port: 3100,
    origin: 'http://127.0.0.1:3100',
    profile: 'local',
  });

describe('server status on Docker Compose', () => {
  test('reports the services Docker lists and a reachable API', async () => {
    await record();
    const { run } = runner(() => ({
      stdout: JSON.stringify([
        JSON.parse(
          composeService({
            name: 'malm-api-1',
            service: 'api',
            state: 'running',
            health: 'healthy',
          }),
        ),
        JSON.parse(
          composeService({ name: 'malm-postgresql-1', service: 'postgresql', state: 'running' }),
        ),
      ]),
    }));
    const result = await composeStatus({ run, probe: () => Promise.resolve(200) });

    expect(result.compose.running).toBe(true);
    expect(result.services).toStrictEqual([
      { name: 'malm-api-1', service: 'api', state: 'running', health: 'healthy', exit_code: null },
      {
        name: 'malm-postgresql-1',
        service: 'postgresql',
        state: 'running',
        health: null,
        exit_code: null,
      },
    ]);
    expect(result.api).toStrictEqual({ origin: 'http://127.0.0.1:3100', reachable: true });
    expect(result.warnings?.[0]).toContain('controls the Docker daemon');
  });

  test('reads the one-object-per-line output of older Compose releases', async () => {
    await record();
    const { run } = runner(() => ({
      stdout: `${composeService({ name: 'malm-api-1', service: 'api', state: 'running' })}\n${composeService({ name: 'malm-controller-1', service: 'controller', state: 'exited', exitCode: 1 })}\n`,
    }));
    const result = await composeStatus({ run, probe: () => Promise.resolve(200) });
    expect(result.services.map((service) => service.service)).toStrictEqual(['api', 'controller']);
    expect(result.services[1]?.exit_code).toBe(1);
  });

  test('keeps the snapshot and names the error when the API does not answer', async () => {
    await record();
    const { run } = runner(() => ({ stdout: '[]' }));
    const result = await composeStatus({
      run,
      probe: () => Promise.reject(new Error('refused')),
    });
    expect(result.compose.running).toBe(false);
    expect(result.api).toStrictEqual({
      origin: 'http://127.0.0.1:3100',
      reachable: false,
      error: 'COMPOSE_API_UNREACHABLE',
    });
  });

  test('reports no record before the first up', async () => {
    const { calls, run } = runner(() => ({ stdout: '[]' }));
    const result = await composeStatus({ run, probe: () => Promise.resolve(200) });
    expect(result.state).toStrictEqual({ exists: false });
    expect(result.warnings).toBeUndefined();
    expect(calls).toStrictEqual([]);
  });

  test('names an action for a stopped server and for an API that does not answer', async () => {
    await record();
    const stopped = await composeStatus({
      run: runner(() => ({ stdout: '[]' })).run,
      probe: () => Promise.resolve(200),
    });
    expect(composeStatusView(stopped).next).toContain('malm server up');

    const unreachable = await composeStatus({
      run: runner(() => ({
        stdout: JSON.stringify([
          JSON.parse(composeService({ name: 'malm-api-1', service: 'api', state: 'running' })),
        ]),
      })).run,
      probe: () => Promise.reject(new Error('refused')),
    });
    const view = composeStatusView(unreachable);
    expect(view.next).toContain('malm server logs api');
    expect(view.tone).toBe('warning');
    expect(view.next).toContain('controls the Docker daemon');
  });
});

describe('server logs on Docker Compose', () => {
  test('streams one service with the requested tail', async () => {
    const streamed: string[][] = [];
    await serverLogs(
      'api',
      { tail: '50', follow: true },
      {
        stream: (argv) => {
          streamed.push(argv);
          return Promise.resolve(0);
        },
      },
    );
    const argv = streamed[0] ?? [];
    expect(argv.slice(0, 2)).toStrictEqual(['docker', 'compose']);
    expect(argv.slice(-5)).toStrictEqual(['logs', '--tail', '50', '--follow', 'api']);
  });

  test('refuses a target that is not a service', () => {
    expect(() => composeLogService('trial')).toThrow(/Unknown logs target/u);
  });
});
