import { jsonObjectSchema, parseJson } from '@malm/contracts';
import { modelConfigSchema } from '@malm/eval-contracts';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { releaseValuesSchema } from '../../apps/cli/src/ai-providers/ai-providers.schema.ts';
import { createCli } from '../../apps/cli/src/cli.ts';
import { printError } from '../../apps/cli/src/presentation.ts';
import { helmImage } from '../../apps/cli/src/server/images.ts';
import {
  dockerIpFormat,
  gatewayRespond,
  keylessControllerImages,
  runner,
  runningServer,
  seedKubeconfig,
  seedState,
  source,
  useGatewayEnvironment,
} from '../../apps/cli/src/server/model-gateway.fixture.ts';
import { modelConfigManifestSchema } from '../../apps/cli/src/server/model-gateway.fixture.schema.ts';
import type { ModelGatewayConfig } from '../../apps/cli/src/server/model-gateway.ts';
import type * as Process from '../../apps/cli/src/server/process.ts';
import { readServerState } from '../../apps/cli/src/server/state.ts';

const fake = vi.hoisted(() => ({ run: vi.fn<typeof Process.runProcess>() }));
vi.mock('../../apps/cli/src/server/process.ts', async (original) => ({
  ...(await original<typeof Process>()),
  runProcess: fake.run,
}));

useGatewayEnvironment();

const signingKey = 's'.repeat(43);
const firstKey = 'sk-fake-openai-first';
const rotatedKey = 'sk-fake-openai-rotated';
const sonnet = 'claude-sonnet-5-5';
const openaiModels = ['gpt-5.5', 'gpt-5.6-sol'];

type ClusterState = {
  config: ModelGatewayConfig;
  values: {
    controller?: { enabled: boolean };
    api: { executionModels: string[]; reviewModels: string[] };
    modelGateway: { podAnnotations: Record<string, string> };
  };
  secretInputs: string[];
  release: 'deployed' | 'failed';
  failNextUpgrade: boolean;
};

const replaceSecret = (state: ClusterState, input: string) => {
  state.secretInputs.push(input);
  const manifest = modelConfigManifestSchema.parse(JSON.parse(input));
  state.config = modelConfigSchema.parse(JSON.parse(manifest.stringData['gateway.json'] ?? ''));
};

/** `helm upgrade --reuse-values` keeps every value except the ones it sets. */
const upgradeRelease = (state: ClusterState, argv: string[]) => {
  const value = (prefix: string) =>
    argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? '';
  state.values.modelGateway.podAnnotations['malm.io/model-config-revision'] = value(
    'modelGateway.podAnnotations.malm\\.io/model-config-revision=',
  );
  const api = releaseValuesSchema.parse({
    api: {
      executionModels: parseJson(value('api.executionModels=')),
      reviewModels: parseJson(value('api.reviewModels=')),
    },
  }).api;
  state.values.api = {
    executionModels: api?.executionModels ?? [],
    reviewModels: api?.reviewModels ?? [],
  };
  // A failed upgrade still records its values as the newest release.
  state.release = state.failNextUpgrade ? 'failed' : 'deployed';
  state.failNextUpgrade = false;
  return state.release === 'failed'
    ? { code: 1, stderr: 'timed out waiting for the condition' }
    : {};
};

const helmReply = (state: ClusterState, argv: string[]) => {
  if (argv.includes('values')) {
    return { stdout: JSON.stringify(state.values) };
  }
  if (argv.includes('list')) {
    return { stdout: JSON.stringify([{ name: 'malm', status: state.release, revision: 2 }]) };
  }
  if (argv.includes('--reuse-values')) {
    return upgradeRelease(state, argv);
  }
  // The install's chart upgrades; the enabling one turns the trial controller on.
  if (argv.includes('controller.enabled=true')) {
    state.values.controller = { enabled: true };
  }
  return {};
};

/** The gateway Secret: written from stdin only, read back as kubectl prints it. */
const writesSecret = (argv: string[]) => argv.includes('replace') || argv.includes('create');

const modelConfigReply = (state: ClusterState, argv: string[], input: string | undefined) => {
  if (input?.includes('gateway.json') && writesSecret(argv)) {
    replaceSecret(state, input);
    return {};
  }
  if (!argv.includes('get') || !argv.includes('malm-model-config')) {
    return undefined;
  }
  return argv.includes('--ignore-not-found')
    ? { stdout: state.secretInputs.length > 0 ? 'secret/malm-model-config\n' : '' }
    : { stdout: Buffer.from(JSON.stringify(state.config)).toString('base64') };
};

/**
 * A running local cluster. With the controller, it is the cluster a
 * Claude-plan-only server leaves: a gateway Secret with no routes, and the
 * plan's model served but not reviewed. Without it, the install's tool calls
 * get the model gateway fixture's replies.
 */
const cluster = (active = '', controller = true) => {
  const state: ClusterState = {
    config: { signingKey, providers: [] },
    values: {
      ...(controller ? { controller: { enabled: true } } : {}),
      api: { executionModels: controller ? [sonnet] : [], reviewModels: [] },
      modelGateway: { podAnnotations: {} },
    },
    secretInputs: [],
    release: 'deployed',
    failNextUpgrade: false,
  };
  const install = gatewayRespond({ namespaceExists: true });
  const tools = runner((argv, calls) => {
    const input = tools.inputs[calls.length - 1];
    if (argv.includes(helmImage)) {
      return helmReply(state, argv);
    }
    if (argv.includes('deploy/malm-postgresql')) {
      return { stdout: active };
    }
    return (
      modelConfigReply(state, argv, input) ??
      (argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
        ? runningServer(argv)
        : install(argv, calls))
    );
  });
  fake.run.mockImplementation(tools.run);
  return { state, calls: tools.calls, inputs: tools.inputs };
};

const seedServer = async (gateway = true) => {
  await seedState(
    gateway
      ? {
          model_config_secret: 'malm-model-config',
          model_config_secret_created: true,
          controller_id: 'a0000000-0000-4000-8000-000000000090',
          trial_apparmor: 'local-unavailable',
        }
      : // A server `up` started with no provider: unsealed images, no gateway or controller.
        { controller_images: keylessControllerImages },
  );
  await seedKubeconfig();
};

const collect = (target: string[]) => (chunk: string | Uint8Array) => {
  target.push(String(chunk));
  return true;
};

const output: string[] = [];
const anyString: unknown = expect.any(String);

const cli = async (argv: string[], json = true) => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(collect(stdout));
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(collect(stderr));
  // Without --json, a terminal on both ends selects human output.
  const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
  Object.defineProperty(process.stdin, 'isTTY', { value: !json, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: !json, configurable: true });
  try {
    await createCli('/unused').parseAsync([...(json ? ['--json'] : []), ...argv], {
      from: 'user',
    });
  } catch (error) {
    printError(error instanceof Error ? error : new Error('non-error failure'), 'json');
  } finally {
    Object.defineProperty(process.stdin, 'isTTY', { value: tty.stdin, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: tty.stdout, configurable: true });
    out.mockRestore();
    err.mockRestore();
  }
  output.push(...stdout, ...stderr);
  process.exitCode = undefined;
  return json ? jsonObjectSchema.parse(JSON.parse(stdout.join(''))) : {};
};

beforeEach(() => {
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  output.length = 0;
});

describe('malm ai-providers on a running local server', () => {
  test('adds, lists, rotates and removes a key without the key leaving stdin', async () => {
    await seedServer();
    const { state, calls } = cluster();
    vi.stubEnv('FIRST_KEY', firstKey);
    vi.stubEnv('OPENAI_API_KEY', rotatedKey);

    expect(await cli(['ai-providers', 'add', 'openai', '--from-env', 'FIRST_KEY'])).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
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
      data: {
        providers: [
          { provider: 'anthropic', state: 'not_configured', models: [] },
          { provider: 'openai', state: 'configured', models: openaiModels },
          { provider: 'deepseek', state: 'not_configured', models: [] },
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
    const { state, calls } = cluster();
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
    const { state, calls } = cluster('ev-1 ex-1\n');

    expect(await cli(['ai-providers', 'add', 'openai', '--from-env', 'UNSET_KEY'])).toMatchObject({
      error: { code: 'AI_PROVIDER_ACTIVE_EXECUTIONS', details: { executions: 'ev-1/ex-1' } },
    });
    expect(state.secretInputs).toStrictEqual([]);
    expect(calls.some((argv) => argv.includes(helmImage))).toBe(false);
  });

  test('never echoes a key passed in place of the provider or variable name', async () => {
    await seedServer();
    const { calls } = cluster();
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
    const { calls } = cluster();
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

  test('the first add installs the trial controller and run images, the second finds them', async () => {
    await seedServer(false);
    const { state, calls } = cluster('', false);
    vi.spyOn(process, 'cwd').mockReturnValue(source);
    vi.stubEnv('OPENAI_API_KEY', firstKey);
    const builds = () => calls.filter((argv) => argv[0] === 'bash').length;
    const enables = () => calls.filter((argv) => argv.includes('controller.enabled=true')).length;

    await cli(['ai-providers', 'add', 'openai', '--from-env'], false);
    expect(output.join('')).toContain('Build: local images');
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
    const { state, calls } = cluster('', false);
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
    const { calls } = cluster('', false);

    expect(await cli(['ai-providers', 'remove', 'openai', '--yes'])).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      data: { provider: 'openai', removed: false, gateway: 'unchanged' },
    });
    expect(calls.some((argv) => argv.includes(helmImage) || argv.includes('replace'))).toBe(false);
  });
});
