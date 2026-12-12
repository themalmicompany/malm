import { chmod, readFile, rm, stat } from 'node:fs/promises';
import { describe, expect, test } from 'vitest';
import {
  composeEnvFile,
  composeFile,
  composeSecretKeysFile,
} from '../../apps/cli/src/server/compose/project.ts';
import { readComposeEnv } from '../../apps/cli/src/server/compose/settings.ts';
import { serverUp } from '../../apps/cli/src/server/compose/up.ts';
import { readServerState, writeServerState } from '../../apps/cli/src/server/state.ts';
import {
  adminLine,
  dockerInfo,
  packageRoot,
  readEnvFile,
  releaseDigests,
  runner,
  useComposeEnvironment,
} from './compose.fixture.ts';

useComposeEnvironment();

const probeReady = () => Promise.resolve(200);

const up = (options: { run: ReturnType<typeof runner>['run']; probe?: () => Promise<number> }) =>
  serverUp(
    {},
    {
      run: options.run,
      probe: options.probe ?? probeReady,
      portInUse: () => Promise.resolve(false),
      socket: { path: '/var/run/docker.sock', runtime: 'engine' as const },
      packageRoot,
      sleep: () => Promise.resolve(),
    },
  );

const respond =
  () =>
  (argv: string[]): { code?: number; stdout?: string; stderr?: string } =>
    dockerInfo(argv) ?? (argv.join(' ').includes('create-admin') ? { stdout: adminLine } : {});

describe('server up on Docker Compose', () => {
  test('renders the project, starts it and records a ready server', async () => {
    const { calls, run } = runner(respond());
    const result = await up({ run });

    expect(result.origin).toBe('http://127.0.0.1:3100');
    expect(result.runtime).toBe('compose');
    expect(result.admin?.email).toBe('admin@malm.local');
    expect(result.admin?.password).toMatch(/^[A-Za-z0-9_-]{24}$/u);
    expect(calls.map((argv) => argv.slice(0, 3).join(' '))).toContain(
      'docker compose --project-name',
    );

    const env = await readEnvFile(composeEnvFile());
    expect(env['MALM_API_IMAGE']).toBe(releaseDigests.api);
    expect(env['MALM_CONTROLLER_IMAGE']).toBe(releaseDigests.controller);
    expect(env['MALM_CONTROLLER_ID']).toMatch(/^[0-9a-f-]{36}$/u);
    const migratorPassword = env['MALM_POSTGRES_MIGRATOR_PASSWORD'] ?? '';
    expect(env['MALM_MIGRATOR_DATABASE_URL']).toContain(
      `malm_migrator:${migratorPassword}@postgresql:5432/malm`,
    );

    const project = await readFile(composeFile(), 'utf8');
    expect(project).toContain('name: malm-server');
    const composeCalls = calls.filter((argv) => argv.slice(0, 2).join(' ') === 'docker compose');
    expect(composeCalls.every((argv) => argv.includes('malm-server'))).toBe(true);
    const record = await readServerState();
    expect(record).toMatchObject({
      runtime: 'compose',
      status: 'ready',
      port: 3100,
      admin: { email: 'admin@malm.local' },
      images: { api: releaseDigests.api },
    });
  });

  test('keeps the values and keys a previous run generated', async () => {
    const first = runner(respond());
    await up({ run: first.run });
    const before = await readEnvFile(composeEnvFile());
    const secretKeys = await readFile(composeSecretKeysFile(), 'utf8');

    // The retry starts from an unfinished record, so it runs the whole install again.
    const recorded = await readServerState();
    if (recorded?.runtime !== 'compose') {
      throw new Error('The test needs a recorded Compose server.');
    }
    await writeServerState({ ...recorded, status: 'in_progress' });
    await up({ run: runner(respond()).run });

    const after = await readEnvFile(composeEnvFile());
    expect(after['MALM_API_DATABASE_PASSWORD']).toBe(before['MALM_API_DATABASE_PASSWORD']);
    expect(after['MALM_BETTER_AUTH_SECRET']).toBe(before['MALM_BETTER_AUTH_SECRET']);
    expect(after['MALM_CONTROLLER_ID']).toBe(before['MALM_CONTROLLER_ID']);
    expect(await readFile(composeSecretKeysFile(), 'utf8')).toBe(secretKeys);
  });

  test('writes the generated values and the key file owner-only', async () => {
    await up({ run: runner(respond()).run });
    expect((await stat(composeEnvFile())).mode & 0o777).toBe(0o600);
    expect((await stat(composeSecretKeysFile())).mode & 0o777).toBe(0o600);
    const env = await readComposeEnv();
    expect(env?.MALM_HOME).toBe(process.env['MALM_HOME']);
  });

  test('refuses compose values another user can read', async () => {
    await up({ run: runner(respond()).run });
    await chmod(composeEnvFile(), 0o644);
    await expect(up({ run: runner(respond()).run })).rejects.toMatchObject({
      code: 'SERVER_SECRETS_PERMISSIONS',
    });
  });

  test('refuses to replace the values of a recorded server that lost them', async () => {
    await up({ run: runner(respond()).run });
    await rm(composeEnvFile());
    await expect(up({ run: runner(respond()).run })).rejects.toMatchObject({
      code: 'SERVER_SECRETS_MISSING',
    });
  });

  test('refuses to replace a recorded server without its encryption key', async () => {
    await up({ run: runner(respond()).run });
    await rm(composeSecretKeysFile());
    await expect(up({ run: runner(respond()).run })).rejects.toMatchObject({
      code: 'SECRET_KEYS_MISSING',
    });
  });

  test('keeps the port the server recorded when --port is not passed', async () => {
    await serverUp(
      { port: 3200, portExplicit: true },
      {
        run: runner(respond()).run,
        probe: probeReady,
        portInUse: () => Promise.resolve(false),
        socket: { path: '/var/run/docker.sock', runtime: 'engine' as const },
        packageRoot,
        sleep: () => Promise.resolve(),
      },
    );
    const recorded = await readServerState();
    if (recorded?.runtime !== 'compose') {
      throw new Error('The test needs a recorded Compose server.');
    }
    await writeServerState({ ...recorded, status: 'in_progress' });
    const result = await serverUp(
      // What the command passes when the person did not name a port.
      { port: 3100, portExplicit: false },
      {
        run: runner(respond()).run,
        probe: probeReady,
        portInUse: () => Promise.resolve(false),
        socket: { path: '/var/run/docker.sock', runtime: 'engine' as const },
        packageRoot,
        sleep: () => Promise.resolve(),
      },
    );

    expect(result.port).toBe(3200);
    expect(result.origin).toBe('http://127.0.0.1:3200');
    expect((await readEnvFile(composeEnvFile()))['MALM_PORT']).toBe('3200');
  });

  test('refuses a recorded Kubernetes server and says how to remove it', async () => {
    await writeServerState({
      schema_version: 2,
      runtime: 'k3d',
      cluster: 'malm',
      registry: 'malm-registry',
      registry_created: true,
      status: 'ready',
      port: 3100,
      origin: 'http://127.0.0.1:3100',
      profile: 'local',
    });
    await expect(up({ run: runner(respond()).run })).rejects.toMatchObject({
      code: 'SERVER_RUNTIME_REPLACED',
    });
  });

  test('refuses another runtime', async () => {
    await expect(
      serverUp({ runtime: 'k3d' }, { run: runner(respond()).run, packageRoot }),
    ).rejects.toMatchObject({ code: 'RUNTIME_UNSUPPORTED' });
  });

  test('reports an API that never answers', async () => {
    await expect(
      up({ run: runner(respond()).run, probe: () => Promise.reject(new Error('refused')) }),
    ).rejects.toMatchObject({ code: 'COMPOSE_API_UNREACHABLE' });
  });
});
