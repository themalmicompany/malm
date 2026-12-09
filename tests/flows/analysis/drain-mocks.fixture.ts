import { vi } from 'vitest';
import { join } from 'node:path';
import type * as FileSystem from 'node:fs/promises';
import { sha256 } from '@malm/contracts';
import type * as ReleaseModule from '../../../apps/api/src/evals/executions/controller/release.ts';
import type * as Control from '../../../apps/api/src/evals/executions/controller/control.ts';
import type * as Model from '../../../apps/api/src/evals/executions/controller/model.ts';
import type { ExecutionControllerConfig } from '../../../apps/api/src/evals/executions/controller/config.schema.ts';
import { host, state } from './drain-host.fixture.ts';

/** Route the analysis controller's host, cluster and model collaborators to fakes. Import before main.ts. */
vi.mock('../../../apps/api/src/evals/executions/controller/state.ts', () => ({
  saveControllerFact: (path: string, value: object) => {
    const text = JSON.stringify(value);
    const existing = state.facts.get(path);
    if (existing !== undefined && existing !== text) {
      throw new Error('Controller fact conflicts with its original durable value.');
    }
    state.facts.set(path, text);
    return Promise.resolve();
  },
  readControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = state.facts.get(path);
    if (text === undefined) {
      return Promise.reject(new Error('No controller fact was stored at that path.'));
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
  optionalControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    state.order.push('read:' + path);
    const text = state.facts.get(path);
    if (text === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
}));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    chown: (path: string, uid: number) => {
      state.owners.set(path, uid);
      return Promise.resolve();
    },
    lchown: (path: string, uid: number) => {
      state.owners.set(path, uid);
      return Promise.resolve();
    },
    // The in-cluster controller's own namespace, as its ServiceAccount mount gives it.
    readFile: (...args: Parameters<typeof actual.readFile>) =>
      args[0] === '/var/run/secrets/kubernetes.io/serviceaccount/namespace'
        ? Promise.resolve('malm\n')
        : actual.readFile(...args),
    chmod: (path: string, mode: number) => {
      state.modes.set(path, mode);
      return Promise.resolve();
    },
    lstat: async (path: string) => {
      const info = await actual.lstat(path);
      const stateRoot = process.env['MALM_FOUND208_STATE_ROOT'] ?? '';
      if (stateRoot && path.startsWith(stateRoot)) {
        Object.defineProperty(info, 'uid', { value: 0 });
        Object.defineProperty(info, 'gid', { value: 2000 });
      }
      return info;
    },
  };
});
vi.mock('../../../apps/api/src/evals/executions/controller/release.ts', async (original) => {
  const release = await original<typeof ReleaseModule>();
  const manifest = {
    files: {
      'dist/controller-analysis.js': { bytes: 1, sha256: 'a'.repeat(64) },
      'dist/controller-analysis-prepare.js': { bytes: 1, sha256: 'a'.repeat(64) },
    },
  };
  return {
    ...release,
    verifyControllerRuntime: () => Promise.resolve(manifest),
    // The real resolver calls the module-internal verifier, so the fixture stubs the pinned lookup;
    // every analysis here uses the installed release, which resolves to the config itself.
    pinnedControllerRuntime: (config: Parameters<typeof release.pinnedControllerRuntime>[0]) =>
      Promise.resolve({ runtime: config, manifest }),
  };
});
vi.mock('../../../apps/api/src/evals/executions/controller/runtime/child.ts', () => ({
  runBoundedChild: (
    config: ExecutionControllerConfig,
    input: { directory: string; entry: string; invocation: unknown },
    signal: AbortSignal,
  ) => host.runBoundedChild(config, input, signal),
}));
vi.mock(
  '../../../apps/api/src/evals/executions/controller/runtime/child-pod.ts',
  async (original) => ({
    ...(await original<object>()),
    childHostProof: (...args: unknown[]) => {
      state.order.push('confirm');
      return host.confirmChildStopped(...args);
    },
  }),
);
vi.mock('../../../apps/api/src/evals/executions/controller/control.ts', async (importOriginal) => ({
  // Keep the real kubeconfig and environment helpers; only cluster calls are fakes.
  ...(await importOriginal<typeof Control>()),
  kubernetesControl: host.kubernetesControl,
  controllerKubectl: host.kubectl,
}));
vi.mock('../../../apps/api/src/evals/executions/controller/capture/files.ts', () => ({
  // The controller test runs on a host without /proc/self/fd; read the same file directly.
  openCaptureFile: async (directory: string, path: string) =>
    (await import('node:fs/promises')).open(join(directory, path), 'r'),
}));
vi.mock('../../../apps/api/src/evals/executions/controller/model.ts', async () => {
  const { bindControllerModelGrant: bind } =
    await import('../../../apps/api/src/evals/executions/controller/model-grant.ts');
  const schema = await import('../../../apps/api/src/evals/model-gateway/gateway.schema.ts').then(
    (module) => module.controllerModelScopeSchema,
  );
  const route = await import('@malm/eval-contracts').then((module) => module.modelRouteForAgent);
  const { createHash } = await import('node:crypto');
  return {
    controllerModelCredential: async ({
      pool,
      owner,
      agent,
      existingOnly = false,
      planAuth = false,
    }: Parameters<typeof Model.controllerModelCredential>[0]) => {
      const scope = schema.parse({
        runtime: 'kubernetes_v1',
        ...owner,
        ...route(agent),
        ...(planAuth ? { plan_auth: true } : {}),
      });
      const nonce = createHash('sha256').update(owner.request_id).digest('base64url');
      const digest = sha256(Buffer.from(nonce));
      await bind(pool, { scope, nonceSha256: digest, create: !existingOnly });
      return { base_url: 'http://127.0.0.1:9', nonce, network: {} };
    },
    readControllerCaptureSecrets: vi.fn(),
    groupedRehearsalNonce: vi.fn(),
  };
});
