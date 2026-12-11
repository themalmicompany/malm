import { beforeEach, describe, expect, test, vi } from 'vitest';
import { helmImage } from '../../apps/cli/src/server/images.ts';
import { source, useGatewayEnvironment } from '../../apps/cli/src/server/model-gateway.fixture.ts';
import { pricePageSchema } from '@malm/eval-contracts';
import type * as Account from '../../apps/cli/src/api-client/account.ts';
import type * as Client from '../../apps/cli/src/api-client/client.ts';
import type * as Process from '../../apps/cli/src/server/process.ts';
import { readServerState } from '../../apps/cli/src/server/state.ts';
import { cli, cluster, output, seedServer, signingKey, sonnet } from './ai-providers.fixture.ts';

const fake = vi.hoisted(() => ({
  run: vi.fn<typeof Process.runProcess>(),
  account: vi.fn(),
  read: vi.fn(),
}));
vi.mock('../../apps/cli/src/server/process.ts', async (original) => ({
  ...(await original<typeof Process>()),
  runProcess: fake.run,
}));
// The local API's priced model catalog, which `--model` checks.
vi.mock('../../apps/cli/src/api-client/account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: fake.account,
}));
vi.mock('../../apps/cli/src/api-client/client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  readApiJson: fake.read,
}));

useGatewayEnvironment();

const firstKey = 'sk-fake-openai-first';
const rotatedKey = 'sk-fake-openai-rotated';
const openaiModels = ['gpt-5.5', 'gpt-5.6-sol'];
const haiku = 'claude-haiku-5-5';
const org = '00000000-0000-4000-8000-0000000000b1';

/** One page of the local API's price catalog: `model` is priced, or nothing is. */
const pricePage = (model?: string) =>
  pricePageSchema.parse({
    schema_version: 1,
    items: model
      ? [
          {
            id: '00000000-0000-4000-8000-0000000000b2',
            provider: 'anthropic',
            model,
            currency: 'USD',
            unit: 'token',
            rates: {
              input: '0.000001',
              output: '0.000005',
              cache_read: null,
              cache_write: null,
              cache_write_1h: null,
            },
            context_rates: [],
            time_dependent: false,
            observed_at: '2026-12-01T00:00:00.000Z',
            source_revision: 'fixture',
            source_url: 'https://example.com/prices.json',
          },
        ]
      : [],
    next_cursor: null,
    last_checked_at: null,
    last_success_at: null,
    sync_status: 'ok',
  });

const anyString: unknown = expect.any(String);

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
      next: 'Run malm ai-providers list to check every provider, then malm eval list and malm eval execute --evaluation <id> to use them.',
      data: {
        provider: 'openai',
        action: 'added',
        models: openaiModels,
        gateway: 'reloaded',
        controller: 'present',
      },
    });
    expect(state.values.api).toStrictEqual({
      executionModels: [...openaiModels, sonnet],
      reviewModels: openaiModels,
    });

    expect(await cli(['ai-providers', 'list'])).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      next: 'Add or replace a key or a plan with malm ai-providers add <anthropic|openai|deepseek|claude-plan|chatgpt-plan>.',
      data: {
        providers: [
          { provider: 'anthropic', state: 'not_configured', models: [] },
          { provider: 'openai', state: 'configured', models: openaiModels },
          { provider: 'deepseek', state: 'not_configured', models: [] },
          { provider: 'claude-plan', state: 'configured', models: [sonnet] },
          { provider: 'chatgpt-plan', state: 'not_configured', models: [] },
        ],
        review_models: openaiModels,
      },
    });
    // `server status` reports what `list` reads, and the plan's state.
    expect(await cli(['server', 'status'])).toMatchObject({
      data: {
        ai_providers: {
          providers: [
            { provider: 'anthropic', state: 'not_configured', models: [] },
            { provider: 'openai', state: 'configured', models: openaiModels },
            { provider: 'deepseek', state: 'not_configured', models: [] },
            { provider: 'claude-plan', state: 'configured', models: [sonnet] },
            { provider: 'chatgpt-plan', state: 'not_configured', models: [] },
          ],
          review_models: openaiModels,
        },
        readiness: { claude_plan: { connected: true, next: null } },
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
      next: 'Run malm ai-providers list to check which providers remain.',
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

  test('--model serves a priced model with the stored key and keeps it when the key rotates', async () => {
    await seedServer();
    const { state, calls } = cluster(fake.run);
    fake.account.mockResolvedValue({
      origin: 'http://127.0.0.1:3100',
      key: 'malm_fixture_key',
      identity: { organization: { id: org } },
    });
    vi.stubEnv('ANTHROPIC_API_KEY', firstKey);
    await cli(['ai-providers', 'add', 'anthropic', '--from-env']);
    vi.stubEnv('ANTHROPIC_API_KEY', '');

    fake.read.mockResolvedValue(pricePage(haiku));
    expect(await cli(['ai-providers', 'add', 'anthropic', '--model', haiku])).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      next: 'Run malm ai-providers list to check every provider, then malm eval list and malm eval execute --evaluation <id> to use them.',
      data: {
        provider: 'anthropic',
        action: 'updated',
        models: [sonnet, haiku],
        gateway: 'reloaded',
        controller: 'present',
      },
    });
    expect(fake.read.mock.lastCall?.[2]).toBe(
      `/v1/orgs/${org}/models?provider=anthropic&model=${haiku}&limit=1`,
    );
    expect(state.values.api).toStrictEqual({
      executionModels: [sonnet, haiku],
      reviewModels: [sonnet, haiku],
    });
    expect(await cli(['ai-providers', 'list'])).toMatchObject({
      data: {
        providers: [
          { provider: 'anthropic', state: 'configured', models: [sonnet, haiku] },
          { provider: 'openai', state: 'not_configured', models: [] },
          { provider: 'deepseek', state: 'not_configured', models: [] },
          { provider: 'claude-plan', state: 'configured', models: [sonnet] },
          { provider: 'chatgpt-plan', state: 'not_configured', models: [] },
        ],
        review_models: [sonnet, haiku],
      },
    });

    vi.stubEnv('ANTHROPIC_API_KEY', rotatedKey);
    expect(await cli(['ai-providers', 'add', 'anthropic', '--from-env'])).toMatchObject({
      data: { action: 'replaced', models: [sonnet, haiku] },
    });
    expect(state.config.providers.map((route) => route.providerKey)).toStrictEqual([rotatedKey]);
    expect([...calls.flat(), ...output].join('\n')).not.toContain(firstKey);
  });

  test('--model refuses an unpriced model before reading a key, and the Claude plan', async () => {
    await seedServer();
    const { state } = cluster(fake.run);
    fake.account.mockResolvedValue({
      origin: 'http://127.0.0.1:3100',
      key: 'malm_fixture_key',
      identity: { organization: { id: org } },
    });
    fake.read.mockResolvedValue(pricePage());

    expect(await cli(['ai-providers', 'add', 'openai', '--model', 'gpt-unknown'])).toMatchObject({
      error: { code: 'AI_PROVIDER_MODEL_UNKNOWN' },
    });
    expect(await cli(['ai-providers', 'add', 'claude-plan', '--model', haiku])).toMatchObject({
      error: { code: 'INVALID_ARGUMENTS' },
    });
    expect(state.secretInputs).toStrictEqual([]);
    expect(output.join('')).not.toContain('gpt-unknown');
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

  test('a Claude plan added to a server with no provider installs the trial controller', async () => {
    await seedServer(false);
    const { state } = cluster(fake.run, { controller: false });
    vi.spyOn(process, 'cwd').mockReturnValue(source);
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', `sk-ant-oat01-${'p'.repeat(80)}`);

    expect(await cli(['ai-providers', 'add', 'claude-plan', '--from-env'])).toMatchObject({
      data: { provider: 'claude-plan', action: 'added', controller: 'installed' },
    });
    expect(state.values.controller).toStrictEqual({ enabled: true });
    expect(state.values.api).toStrictEqual({ executionModels: [sonnet], reviewModels: [] });
  });

  test('the first add installs the trial controller and run images, the second finds them', async () => {
    await seedServer(false);
    const { state, calls } = cluster(fake.run, { controller: false });
    vi.spyOn(process, 'cwd').mockReturnValue(source);
    vi.stubEnv('OPENAI_API_KEY', firstKey);
    const builds = () => calls.filter((argv) => argv[0] === 'bash').length;
    const enables = () => calls.filter((argv) => argv.includes('controller.enabled=true')).length;

    await cli(['ai-providers', 'add', 'openai', '--from-env'], false);
    expect(output.join('')).toContain('Images: build or pull the local images');
    expect(output.join('')).toContain('Install: Malm chart');
    expect(output.join('')).toContain('OpenAI key added');
    expect(state.values.controller).toStrictEqual({ enabled: true });
    expect(state.config.providers.map((route) => route.providerKey)).toStrictEqual([firstKey]);
    expect(await readServerState()).toMatchObject({
      status: 'ready',
      model_config_secret_created: true,
      trial_apparmor: 'local-unavailable',
      controller_images: { runtime_catalog_sha256: anyString },
    });
    const installCalls = calls.length;
    expect(builds()).toBeGreaterThan(0);
    expect(enables()).toBe(1);

    vi.stubEnv('OPENAI_API_KEY', rotatedKey);
    expect(await cli(['ai-providers', 'add', 'openai', '--from-env'])).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      next: 'Run malm ai-providers list to check every provider, then malm eval list and malm eval execute --evaluation <id> to use them.',
      data: {
        provider: 'openai',
        action: 'replaced',
        models: openaiModels,
        gateway: 'reloaded',
        controller: 'present',
      },
    });
    const second = calls.slice(installCalls);
    expect(
      second.some((argv) => argv[0] === 'bash' || argv.includes('controller.enabled=true')),
    ).toBe(false);
    // Only the reload upgrade, which reuses the release values, runs on the second add.
    expect(
      second.filter((argv) => argv.includes(helmImage) && argv.includes('upgrade')),
    ).toHaveLength(1);
    expect(second.find((argv) => argv.includes('upgrade'))).toContain('--reuse-values');
    expect([...calls.flat(), ...output].join('\n')).not.toContain(firstKey);
  });

  test('an interrupted install saves no key, and each rerun resumes until it converges', async () => {
    await seedServer(false);
    const { state, calls } = cluster(fake.run, { controller: false });
    vi.spyOn(process, 'cwd').mockReturnValue(source);
    vi.stubEnv('OPENAI_API_KEY', firstKey);
    const tools = fake.run.getMockImplementation();
    const failures = { build: true, enable: false };
    fake.run.mockImplementation((argv, options) => {
      const failed = { code: 1, stdout: '', stderr: 'interrupted' };
      if (failures.build && argv[0] === 'bash') {
        failures.build = false;
        return Promise.resolve(failed);
      }
      if (failures.enable && argv.includes('controller.enabled=true')) {
        failures.enable = false;
        return Promise.resolve(failed);
      }
      return tools ? tools(argv, options) : Promise.reject(new Error('no runner'));
    });
    const before = await readServerState();

    // The image build fails: no Helm call, no Secret, no state change.
    expect(await cli(['ai-providers', 'add', 'openai', '--from-env'])).toMatchObject({
      error: { code: 'CONTROLLER_IMAGE_BUILD_FAILED' },
    });
    expect(state.secretInputs).toStrictEqual([]);
    expect(calls.some((argv) => argv.includes(helmImage))).toBe(false);
    expect(await readServerState()).toStrictEqual(before);

    // The enabling upgrade fails after the gateway Secret exists: the key is still not saved.
    failures.enable = true;
    expect(await cli(['ai-providers', 'add', 'openai', '--from-env'])).toMatchObject({
      error: { code: 'INSTALL_FAILED' },
    });
    expect(state.config.providers).toStrictEqual([]);
    expect(state.values.controller).toBeUndefined();

    expect(await cli(['ai-providers', 'add', 'openai', '--from-env'])).toMatchObject({
      data: { action: 'added', controller: 'installed', gateway: 'reloaded' },
    });
    expect(state.values.controller).toStrictEqual({ enabled: true });
    expect(state.config.providers.map((route) => route.providerKey)).toStrictEqual([firstKey]);
  });

  test('remove on a server with no AI provider changes nothing', async () => {
    await seedServer(false);
    const { calls } = cluster(fake.run, { controller: false });

    expect(await cli(['ai-providers', 'remove', 'openai', '--yes'])).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      next: 'Run malm ai-providers list to check which providers remain.',
      data: { provider: 'openai', removed: false, gateway: 'unchanged' },
    });
    expect(calls.some((argv) => argv.includes(helmImage) || argv.includes('replace'))).toBe(false);
  });
});
