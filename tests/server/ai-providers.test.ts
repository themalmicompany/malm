import { beforeEach, describe, expect, test, vi } from 'vitest';
import { helmImage } from '../../apps/cli/src/server/images.ts';
import type * as Process from '../../apps/cli/src/server/process.ts';
import { useServerEnvironment } from './server.fixture.ts';
import { cli, cluster, output, seedServer, signingKey, sonnet } from './ai-providers.fixture.ts';

const fake = vi.hoisted(() => ({ run: vi.fn<typeof Process.runProcess>() }));
vi.mock('../../apps/cli/src/server/process.ts', async (original) => ({
  ...(await original<typeof Process>()),
  runProcess: fake.run,
}));

useServerEnvironment();

const firstKey = 'sk-fake-openai-first';
const rotatedKey = 'sk-fake-openai-rotated';
const openaiModels = ['gpt-5.5', 'gpt-5.6-sol'];

beforeEach(() => {
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  output.length = 0;
});

describe('malm ai-providers on a running local server', () => {
  test('adds, lists, rotates and removes a key without the key leaving stdin', async () => {
    await seedServer();
    const { state, calls } = cluster(fake.run);
    vi.stubEnv('FIRST_KEY', firstKey);
    vi.stubEnv('OPENAI_API_KEY', rotatedKey);

    expect(await cli(['ai-providers', 'add', 'openai', '--from-env', 'FIRST_KEY'])).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      data: { provider: 'openai', action: 'added', models: openaiModels, gateway: 'reloaded' },
    });
    expect(state.values.api).toStrictEqual({
      executionModels: [...openaiModels, sonnet],
      reviewModels: openaiModels,
    });

    expect(await cli(['ai-providers', 'list'])).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      data: {
        providers: [
          { provider: 'anthropic', state: 'not_configured', models: [] },
          { provider: 'openai', state: 'configured', models: openaiModels },
          { provider: 'deepseek', state: 'not_configured', models: [] },
          { provider: 'claude-plan', state: 'configured', models: [sonnet] },
        ],
      },
    });

    // Rotate in a human terminal: the default variable, a new key, the same signing key.
    await cli(['ai-providers', 'add', 'openai', '--from-env'], false);
    expect(state.config.signingKey).toBe(signingKey);
    expect(state.config.providers.map((route) => route.providerKey)).toStrictEqual([rotatedKey]);
    expect(state.secretInputs.at(-1)).toContain(signingKey);

    const upgrades = () => calls.filter((argv) => argv.includes('upgrade')).length;
    expect(upgrades()).toBe(2);
    expect(await cli(['ai-providers', 'add', 'openai', '--from-env'])).toMatchObject({
      data: { action: 'replaced', gateway: 'unchanged' },
    });
    expect(upgrades()).toBe(2);

    expect(await cli(['ai-providers', 'remove', 'openai'])).toMatchObject({
      error: { code: 'AI_PROVIDER_CONFIRMATION_REQUIRED' },
    });
    expect(state.config.providers).toHaveLength(1);
    expect(await cli(['ai-providers', 'remove', 'openai', '--yes'])).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      data: { provider: 'openai', removed: true, gateway: 'reloaded' },
    });
    expect(state.config).toStrictEqual({ signingKey, providers: [] });
    expect(state.values.api).toStrictEqual({ executionModels: [sonnet], reviewModels: [] });

    const visible = [...calls.flat(), ...output].join('\n');
    expect(output.join('')).toContain('OpenAI key replaced');
    for (const key of [firstKey, rotatedKey, signingKey]) {
      expect(visible).not.toContain(key);
    }
  });

  test('a rerun after a failed reload reloads instead of reporting it unchanged', async () => {
    await seedServer();
    const { state, calls } = cluster(fake.run);
    state.failNextUpgrade = true;
    vi.stubEnv('OPENAI_API_KEY', firstKey);

    expect(await cli(['ai-providers', 'add', 'openai', '--from-env'])).toMatchObject({
      error: { code: 'INSTALL_FAILED' },
    });
    expect(await cli(['ai-providers', 'add', 'openai', '--from-env'])).toMatchObject({
      data: { action: 'replaced', gateway: 'reloaded' },
    });
    expect(state.release).toBe('deployed');
    expect(calls.filter((argv) => argv.includes('upgrade'))).toHaveLength(2);
  });

  test('refuses while an execution is active, before reading the key', async () => {
    await seedServer();
    const { state, calls } = cluster(fake.run, { active: 'ev-1 ex-1\n' });

    expect(await cli(['ai-providers', 'add', 'openai', '--from-env', 'UNSET_KEY'])).toMatchObject({
      error: { code: 'AI_PROVIDER_ACTIVE_EXECUTIONS', details: { executions: 'ev-1/ex-1' } },
    });
    expect(state.secretInputs).toStrictEqual([]);
    expect(calls.some((argv) => argv.includes(helmImage))).toBe(false);
  });

  test('never echoes a key passed in place of the provider or variable name', async () => {
    await seedServer();
    const { calls } = cluster(fake.run);
    const pastedKey = 'sk_fixture_pasted_key';

    expect(await cli(['ai-providers', 'add', pastedKey])).toMatchObject({
      error: { code: 'INVALID_ARGUMENTS' },
    });
    expect(await cli(['ai-providers', 'add', 'openai', '--from-env', pastedKey])).toMatchObject({
      error: { code: 'INVALID_ARGUMENTS' },
    });
    expect(output.length).toBeGreaterThan(0);
    expect([...calls.flat(), ...output].join('\n')).not.toContain(pastedKey);
  });

  test('refuses another server origin without touching the cluster', async () => {
    await seedServer();
    const { calls } = cluster(fake.run);
    vi.stubEnv('OPENAI_API_KEY', firstKey);

    expect(
      await cli([
        '--api-origin',
        'https://malm.example.com',
        'ai-providers',
        'add',
        'openai',
        '--from-env',
      ]),
    ).toMatchObject({ error: { code: 'AI_PROVIDER_REMOTE_UNSUPPORTED' } });
    expect(calls).toStrictEqual([]);
  });

  test('refuses a server started without a provider key or plan', async () => {
    await seedServer(false);
    const { calls } = cluster(fake.run);

    expect(await cli(['ai-providers', 'remove', 'openai', '--yes'])).toMatchObject({
      error: { code: 'AI_PROVIDER_CONTROLLER_MISSING' },
    });
    expect(calls).toStrictEqual([]);
  });
});
