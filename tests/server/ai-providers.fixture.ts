import { jsonObjectSchema, parseJson } from '@malm/contracts';
import { modelConfigSchema } from '@malm/eval-contracts';
import { vi, type Mock } from 'vitest';
import { releaseValuesSchema } from '../../apps/cli/src/ai-providers/ai-providers.schema.ts';
import { createCli } from '../../apps/cli/src/cli.ts';
import { printError } from '../../apps/cli/src/presentation.ts';
import { helmImage } from '../../apps/cli/src/server/images.ts';
import { modelConfigManifestSchema } from '../../apps/cli/src/server/model-gateway.fixture.schema.ts';
import type { ModelGatewayConfig } from '../../apps/cli/src/server/model-gateway.ts';
import type { runProcess } from '../../apps/cli/src/server/process.ts';
import { configMapManifestSchema, secretManifestSchema } from './ai-providers.fixture.schema.ts';
import {
  dockerIpFormat,
  gatewayRespond,
  keylessControllerImages,
  runner,
  runningServer,
  seedKubeconfig,
  seedState,
} from '../../apps/cli/src/server/model-gateway.fixture.ts';

export const signingKey = 's'.repeat(43);
export const sonnet = 'claude-sonnet-5-5';

type ClusterState = {
  config: ModelGatewayConfig;
  values: {
    controller?: { enabled: boolean };
    api: { executionModels: string[]; reviewModels: string[] };
    modelGateway: { podAnnotations: Record<string, string> };
  };
  secretInputs: string[];
  /** The `malm-claude-plan` token in the release namespace, if any. */
  planToken: string | undefined;
  /** Per-execution plan Secrets created in the trial namespace, by name. */
  executionSecrets: Record<string, string>;
  /** The Codex `auth.json` each per-execution plan Secret carries, by name. */
  executionAuthJson: Record<string, string>;
  /** The ChatGPT plan's models in its ConfigMap, if the plan is added. */
  chatgptModels: string[] | undefined;
  /** The controller's per-analysis copies of the plan token, by name. */
  analysisCopies: string[];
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

const controllerDeployment = JSON.stringify({
  spec: {
    template: {
      spec: { containers: [{ env: [{ name: 'CONTROLLER_NAMESPACE', value: 'malm-trials' }] }] },
    },
  },
});

/** kubectl `create`/`replace` of a plan Secret, read from stdin as the CLI sends it. */
const writePlanSecret = (state: ClusterState, argv: string[], input: string) => {
  const manifest = secretManifestSchema.parse(JSON.parse(input));
  const token = Buffer.from(manifest.data['oauth-token'] ?? '', 'base64').toString('utf8');
  if (manifest.metadata.name !== 'malm-claude-plan') {
    const authJson = manifest.data['auth.json'];
    if (authJson !== undefined) {
      state.executionAuthJson[manifest.metadata.name] = Buffer.from(authJson, 'base64').toString();
    }
    if (manifest.data['oauth-token'] !== undefined) {
      state.executionSecrets[manifest.metadata.name] = token;
    }
    return {};
  }
  if (argv.includes('create') && state.planToken !== undefined) {
    return { code: 1, stderr: 'Error from server (AlreadyExists): secrets "malm-claude-plan"' };
  }
  state.planToken = token;
  return {};
};

const planSecretReply = (state: ClusterState, argv: string[]) => {
  const present = state.planToken !== undefined;
  if (argv.includes('delete')) {
    state.planToken = undefined;
  }
  return { stdout: present ? 'secret/malm-claude-plan\n' : '' };
};

/** `server status` reads pods and nodes (none are reported); `eval execute` the controller's. */
const workloadReply = (argv: string[], controller: boolean) => {
  if (argv.at(-3) === 'pods' || argv.at(-3) === 'nodes') {
    return { stdout: JSON.stringify({ items: [] }) };
  }
  return controller && argv.includes('deployment') ? { stdout: controllerDeployment } : undefined;
};

const writesSecret = (argv: string[]) => argv.includes('replace') || argv.includes('create');

/** The gateway Secret: written from stdin only, read back as kubectl prints it. */
const modelConfigReply = (state: ClusterState, argv: string[], input: string | undefined) => {
  if (input?.includes('gateway.json') === true && writesSecret(argv)) {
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

const claudePlanReply = (state: ClusterState, argv: string[], input: string | undefined) => {
  if (argv.includes('app.kubernetes.io/managed-by=malm-controller,malm.dev/analysis-id')) {
    state.analysisCopies = [];
    return {};
  }
  if (argv.includes('malm-claude-plan')) {
    return planSecretReply(state, argv);
  }
  if (input?.includes('"kind":"Secret"') === true && !input.includes('malm-model-config')) {
    return writePlanSecret(state, argv, input);
  }
  return undefined;
};

/** The ChatGPT plan's ConfigMap: applied from stdin, read and deleted by name. */
const chatgptPlanReply = (state: ClusterState, argv: string[], input: string | undefined) => {
  if (input?.includes('"kind":"ConfigMap"') === true) {
    state.chatgptModels = configMapManifestSchema.parse(JSON.parse(input)).data.models;
    return {};
  }
  if (!argv.includes('malm-chatgpt-plan')) {
    return undefined;
  }
  const saved = state.chatgptModels;
  if (argv.includes('delete')) {
    state.chatgptModels = undefined;
    return { stdout: saved ? 'configmap/malm-chatgpt-plan\n' : '' };
  }
  return { stdout: saved ? JSON.stringify(saved) : '' };
};

const planReply = (state: ClusterState, argv: string[], input: string | undefined) =>
  chatgptPlanReply(state, argv, input) ?? claudePlanReply(state, argv, input);

/**
 * The cluster a running local server leaves. With the controller: a gateway
 * Secret with no routes and, with `plan`, the Claude plan's Secret and model
 * served but not reviewed. Without it, the install's tool calls get the model
 * gateway fixture's replies.
 */
export const cluster = (
  fake: Mock<typeof runProcess>,
  {
    active = '',
    controller = true,
    plan = controller,
  }: { active?: string; controller?: boolean; plan?: boolean } = {},
) => {
  const state: ClusterState = {
    config: { signingKey, providers: [] },
    values: {
      ...(controller ? { controller: { enabled: true } } : {}),
      api: { executionModels: plan ? [sonnet] : [], reviewModels: [] },
      modelGateway: { podAnnotations: {} },
    },
    secretInputs: [],
    planToken: plan ? 'sk-ant-oat01-fixture-plan' : undefined,
    executionSecrets: {},
    executionAuthJson: {},
    chatgptModels: undefined,
    analysisCopies: [],
    release: 'deployed',
    failNextUpgrade: false,
  };
  const install = gatewayRespond({ namespaceExists: true });
  const fallback = (argv: string[], calls: string[][]) =>
    argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
      ? runningServer(argv)
      : install(argv, calls);
  const tools = runner((argv, calls) => {
    const input = tools.inputs[calls.length - 1];
    if (argv.includes(helmImage)) {
      return helmReply(state, argv);
    }
    if (argv.includes('deploy/malm-postgresql')) {
      return { stdout: active };
    }
    return (
      workloadReply(argv, controller) ??
      planReply(state, argv, input) ??
      modelConfigReply(state, argv, input) ??
      fallback(argv, calls)
    );
  });
  fake.mockImplementation(tools.run);
  return { state, calls: tools.calls, inputs: tools.inputs };
};

export const seedServer = async (gateway = true) => {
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

/** Everything the CLI printed in this test, on either stream. */
export const output: string[] = [];

export const cli = async (argv: string[], json = true) => {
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
