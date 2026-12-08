import { readFile, writeFile } from 'node:fs/promises';
import { jsonObjectSchema, parseJson } from '@malm/contracts';
import { modelConfigSchema } from '@malm/eval-contracts';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { releaseValuesSchema } from '../../apps/cli/src/ai-providers/ai-providers.schema.ts';
import { createCli } from '../../apps/cli/src/cli.ts';
import { printError } from '../../apps/cli/src/presentation.ts';
import { helmImage } from '../../apps/cli/src/server/images.ts';
import { modelConfigManifestSchema } from '../../apps/cli/src/server/model-gateway.fixture.schema.ts';
import type { ModelGatewayConfig } from '../../apps/cli/src/server/model-gateway.ts';
import type * as Process from '../../apps/cli/src/server/process.ts';
import { serverStatePath } from '../../apps/cli/src/server/state.ts';
import { runner, seedKubeconfig, seedState, useServerEnvironment } from './server.fixture.ts';

const fake = vi.hoisted(() => ({ run: vi.fn<typeof Process.runProcess>() }));
vi.mock('../../apps/cli/src/server/process.ts', async (original) => ({
  ...(await original<typeof Process>()),
  runProcess: fake.run,
}));

useServerEnvironment();

const signingKey = 's'.repeat(43);
const firstKey = 'sk-fake-openai-first';
const rotatedKey = 'sk-fake-openai-rotated';
const sonnet = 'claude-sonnet-5-5';
const openaiModels = ['gpt-5.5', 'gpt-5.6-sol'];

type ClusterState = {
  config: ModelGatewayConfig;
  values: {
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
  return upgradeRelease(state, argv);
};

/**
 * The cluster a Claude-plan-only server leaves: a gateway Secret with no routes,
 * and the plan's model served but not reviewed.
 */
const cluster = (active = '') => {
  const state: ClusterState = {
    config: { signingKey, providers: [] },
    values: {
      api: { executionModels: [sonnet], reviewModels: [] },
      modelGateway: { podAnnotations: {} },
    },
    secretInputs: [],
    release: 'deployed',
    failNextUpgrade: false,
  };
  const tools = runner((argv, calls) => {
    const input = tools.inputs[calls.length - 1];
    if (argv.includes(helmImage)) {
      return helmReply(state, argv);
    }
    if (argv.includes('deploy/malm-postgresql')) {
      return { stdout: active };
    }
    if (argv.includes('replace') && input !== undefined) {
      replaceSecret(state, input);
      return {};
    }
    return { stdout: Buffer.from(JSON.stringify(state.config)).toString('base64') };
  });
  fake.run.mockImplementation(tools.run);
  return { state, calls: tools.calls };
};

const seedServer = async (gateway = true) => {
  await seedState();
  await seedKubeconfig();
  const record = jsonObjectSchema.parse(JSON.parse(await readFile(serverStatePath(), 'utf8')));
  const keyed = gateway
    ? {
        model_config_secret: 'malm-model-config',
        model_config_secret_created: true,
        controller_id: 'a0000000-0000-4000-8000-000000000090',
        trial_apparmor: 'local-unavailable',
      }
    : {};
  await writeFile(serverStatePath(), JSON.stringify({ ...record, ...keyed }), { mode: 0o600 });
};

const collect = (target: string[]) => (chunk: string | Uint8Array) => {
  target.push(String(chunk));
  return true;
};

const output: string[] = [];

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

  test('refuses a server started without a provider key or plan', async () => {
    await seedServer(false);
    const { calls } = cluster();

    expect(await cli(['ai-providers', 'remove', 'openai', '--yes'])).toMatchObject({
      error: { code: 'AI_PROVIDER_CONTROLLER_MISSING' },
    });
    expect(calls).toStrictEqual([]);
  });
});
