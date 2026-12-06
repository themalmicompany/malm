import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, vi } from 'vitest';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import {
  computeCaptureDirectory,
  controllerComputeWorkspace,
  controllerTrialCheckpointSchema,
  controllerCaptureInvocationSchema,
  controllerReportInvocationSchema,
  controllerRuntimeInvocationSchema,
} from '@malm/eval-contracts';
import { executeAssignedEvaluation } from '../../../apps/evals/src/execution/assigned/execute.ts';
import { launchHarbor } from '../../../apps/evals/src/execution/harbor/launch-harbor.ts';
import { createTrialLifecycleRecorder } from '../../../apps/evals/src/execution/harbor/record-trial-lifecycle.ts';
import { controllerChannel } from '../../../apps/evals/src/execution/kubernetes/controller-channel.ts';
import { renderInteractiveControllerReport } from '../../../apps/evals/src/results/interactive/interactive-report.ts';
import { renderControllerReport } from '../../../apps/evals/src/results/html/render-controller-report.ts';
import { readTrialRecords } from '../../../apps/evals/src/storage/trial-storage.ts';
import { collectTrialCheckpoint } from '../../../apps/evals/src/supervision/capture/collect.ts';
import { coreFlowArtifact } from './controller-preparation.fixture.ts';
import { saveControllerFact } from '../../../apps/api/src/evals/executions/controller/state.ts';
import { computeNamespace } from '../../../apps/api/src/evals/executions/controller/config.schema.ts';
import {
  captureVault,
  takeCaptureCustody,
} from '../../../apps/api/src/evals/executions/controller/capture/files.ts';

const now = () => new Date().toISOString();
export {
  coreFlowArtifact,
  prepareFixtureExecution as prepareCoreFlowExecution,
} from './controller-preparation.fixture.ts';
export const coreFlowOutputPath = '/workspace/outputs/result.json';
export const coreFlowOutputSha = sha256(Buffer.from('{"value":42}\n'));
const resources = {
  memory_max: '1879048192',
  swap_max: '0',
  pids_max: '256',
  cpu_max: '100000 100000',
  memory_peak: '1048576',
};
const fixtureCli = fileURLToPath(
  new URL('../../kubernetes/fixtures/fixture-cli.ts', import.meta.url),
);

// Replace the OS and Kubernetes boundary. Controller ownership, storage and all
// durable lifecycle writes still run in the production services.
vi.mock(
  import('../../../apps/api/src/evals/executions/controller/control.ts'),
  async (original) => {
    const actual = await original();
    return {
      ...actual,
      kubernetesControl: (_config, request) => {
        if (request.protocol !== 'controller_kubernetes_v1') {
          return Promise.reject(new Error('Expected trial placement control.'));
        }
        const { operation, environment, context_id } = request;
        switch (operation) {
          case 'plan':
            return Promise.resolve({
              pod: {},
              disk_mib: environment.disk_mib ?? 1024,
              egress: [],
              allow_fixture: true,
            });
          case 'place':
            return Promise.resolve({
              state: 'ready',
              identity: {
                namespace: environment.namespace,
                name: 'trial-' + context_id.replaceAll('-', ''),
                uid: randomUUID(),
                disk_uid: randomUUID(),
                volume_uid: randomUUID(),
                node_name: 'fixture-node',
                node_uid: randomUUID(),
              },
              phase: 'Running',
              image_ids: [],
            });
          case 'stop':
            return Promise.resolve(
              toJsonValue({
                identity: request.identity,
                node_runtime_absent: true,
                observed_at: now(),
              }),
            );
          case 'release':
            return Promise.resolve(
              toJsonValue({
                identity: request.identity,
                workspace_absent: true,
                acknowledgement_sha256: request.acknowledgement_sha256,
                observed_at: now(),
              }),
            );
          case 'capture-reviewer':
          case 'confirm-absent':
          case 'discard-unstarted':
          case 'observe':
            return Promise.reject(new Error(`Unexpected Kubernetes operation: ${operation}`));
        }
      },
    };
  },
);

vi.mock(
  import('../../../apps/api/src/evals/executions/controller/runtime/child-pod.ts'),
  async (original) => ({
    ...(await original()),
    childHostProof: (_config, unit) =>
      Promise.resolve({
        kind: 'pod' as const,
        protocol: 'controller_child_pod_v1' as const,
        unit,
        pods: [],
        node_runtime_absent: true as const,
        workspace_absent: true as const,
        observed_at: now(),
      }),
  }),
);

// The compute pod is this process: its workspace is the local runtime mount.
vi.mock(
  import('../../../apps/api/src/evals/executions/controller/runtime/compute-placement.ts'),
  async (original) => {
    const actual = await original();
    return {
      ...actual,
      placeComputeRuntime: async (config, { scope, group, image }) => {
        // CI mounts the workspace itself, so clear only what an earlier case left in it.
        await mkdir(controllerComputeWorkspace, { recursive: true, mode: 0o700 });
        for (const entry of await readdir(controllerComputeWorkspace)) {
          await rm(join(controllerComputeWorkspace, entry), { recursive: true, force: true });
        }
        const name = actual.computeName(config, scope, group);
        const allocation = {
          name,
          namespace: computeNamespace(config),
          image,
          intent_id: randomUUID(),
          placement: {
            pod_uid: randomUUID(),
            claim_uid: randomUUID(),
            volume_uid: randomUUID(),
            volume_name: 'runtime-volume',
            node_name: 'fixture-node',
            node_uid: randomUUID(),
            artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
          },
        };
        const journal = join(config.CONTROLLER_STATE_DIRECTORY, 'compute', name);
        await mkdir(journal, { recursive: true, mode: 0o700 });
        await saveControllerFact(join(journal, 'placement.json'), allocation);
        return allocation;
      },
    };
  },
);

vi.mock(
  import('../../../apps/api/src/evals/executions/controller/runtime/compute-inputs.ts'),
  async (original) => ({
    ...(await original()),
    stageComputeInputs: async (_config, _compute, inputs) => {
      await cp(inputs, join(controllerComputeWorkspace, 'inputs'), { recursive: true });
    },
  }),
);

vi.mock(
  import('../../../apps/api/src/evals/executions/controller/runtime/compute-access.ts'),
  async (original) => ({
    ...(await original()),
    grantComputeTrialAccess: () => Promise.resolve(),
    revokeComputeTrialAccess: () => Promise.resolve(),
  }),
);

vi.mock(
  import('../../../apps/api/src/evals/executions/controller/runtime/compute-lifecycle.ts'),
  async (original) => ({
    ...(await original()),
    releaseSettledComputeGroup: () => Promise.resolve(null),
  }),
);

// Stands in for the kubectl export: move the compute checkpoint into controller custody.
vi.mock(
  import('../../../apps/api/src/evals/executions/controller/capture/compute-download.ts'),
  () => ({
    downloadComputeCapture: async (_config, _allocation, identity, root) => {
      const spool = join(computeCaptureDirectory(identity), 'checkpoint');
      const bytes = await readFile(join(spool, 'manifest.json')).catch(() => null);
      if (!bytes) {
        return null;
      }
      const manifest = controllerTrialCheckpointSchema.parse(parseJson(bytes.toString('utf8')));
      const staged = join(await captureVault(root), 'export');
      await cp(spool, staged, { recursive: true });
      await chmod(staged, 0o500);
      return {
        protocol: 'controller_capture_v1' as const,
        directory: await takeCaptureCustody(root, staged, 0),
        manifest,
        sha256: canonicalJson(toJsonValue(manifest)).hash,
      };
    },
  }),
);

/** The compute runtime's framed stdio, answered by the controller's dispatcher in-process. */
const framedTransport = (dispatch: (line: string) => Promise<unknown>) => {
  const requests = new PassThrough();
  const replies = new PassThrough();
  createInterface({ input: requests, crlfDelay: Infinity }).on('line', (line) => {
    void dispatch(line).then((reply) => replies.write(JSON.stringify(reply) + '\n'));
  });
  const lines = createInterface({ input: replies, crlfDelay: Infinity });
  return {
    replies: lines[Symbol.asyncIterator](),
    output: requests,
    close: () => {
      // As in production: a destroyed stream does not end readline's iterator.
      lines.close();
      requests.destroy();
      replies.destroy();
    },
  };
};

vi.mock(
  import('../../../apps/api/src/evals/executions/controller/release.ts'),
  async (original) => ({
    ...(await original()),
    // The host adapter runs loaded source in place of an installed release.
    pinnedControllerRuntime: (config, digest) => {
      expect(digest).toBe(coreFlowArtifact);
      return Promise.resolve({
        runtime: config,
        manifest: { node: '22.23.5' as const, files: {} },
      });
    },
  }),
);

vi.mock(
  import('../../../apps/api/src/evals/executions/controller/runtime/child.ts'),
  async (original) => ({
    ...(await original()),
    runBoundedChild: async (_config, input, signal) => {
      const reply = (value: object) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
      if (input.entry === 'kubernetes.js') {
        const { assignment, scope } = controllerRuntimeInvocationSchema.parse(input.invocation);
        const { dispatch } = input;
        expect.assert(dispatch);
        const cancellation = new AbortController();
        const abort = () => {
          cancellation.abort(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
        try {
          signal.throwIfAborted();
          const transport = framedTransport(dispatch);
          const channel = controllerChannel(transport, cancellation, [scope]);
          try {
            const run = await executeAssignedEvaluation(assignment, {
              signal: cancellation.signal,
              onTrialStart: async (event) => {
                const placement = await channel.start(event);
                expect.assert(placement);
                return toJsonValue(placement);
              },
            });
            expect(run.status, JSON.stringify(run.failure ?? run.grading_errors)).toBe('completed');
            return reply({ execution_id: run.execution_id, status: run.status, resources });
          } finally {
            await channel.close();
          }
        } finally {
          signal.removeEventListener('abort', abort);
        }
      }
      if (input.entry === 'trial-capture.js') {
        const { collection } = controllerCaptureInvocationSchema.parse(input.invocation);
        // The capture entry creates the pod's spool parent before collecting.
        await mkdir(dirname(collection.spool_directory), { mode: 0o700 });
        const captured = await collectTrialCheckpoint(collection);
        return reply({
          protocol: 'controller_capture_v1',
          directory: captured.directory,
          manifest: captured.manifest,
          sha256: captured.sha256,
        });
      }
      if (input.entry === 'controller-report.js') {
        const { directory, summary, interactive } = controllerReportInvocationSchema.parse(
          input.invocation,
        );
        const html = Buffer.from(await renderControllerReport(summary));
        const path = join(directory, 'report.html');
        await writeFile(path, html, { mode: 0o600 });
        let interactiveFile;
        if (interactive) {
          const body = Buffer.from(await renderInteractiveControllerReport(directory, summary));
          const name = 'interactive-report.html';
          await writeFile(join(directory, name), body, { mode: 0o600 });
          interactiveFile = { path: name, bytes: body.length, sha256: sha256(body) };
        }
        return reply({
          path,
          bytes: html.length,
          sha256: sha256(html),
          ...(interactiveFile ? { interactive: interactiveFile } : {}),
          resources,
        });
      }
      throw new Error(`Unexpected controller child: ${input.entry}`);
    },
  }),
);

vi.mock(import('../../../apps/evals/src/execution/harbor/launch-harbor.ts'), () => ({
  // Produce native task evidence from a real process, then let the production
  // lifecycle recorder and runtime grade it.
  launchHarbor: vi.fn<typeof launchHarbor>(),
}));

vi.mocked(launchHarbor).mockImplementation(async (input) => {
  const [trial] = await readTrialRecords(input.workspaceDirectory);
  expect.assert(trial);
  const harbor = join(
    input.workspaceDirectory,
    'trials',
    trial.trial_id,
    'attempts',
    String(trial.attempt),
    'evidence',
    'harbor',
    `${trial.trial_id}__a${String(trial.attempt)}`,
  );
  const record = await createTrialLifecycleRecorder(
    input.workspaceDirectory,
    input.trialIds,
    input.agentIndexes,
    input.onTrialCompleted,
  );
  const harborId = randomUUID();
  const started = {
    event: 'trial_started',
    harbor_trial_id: harborId,
    timestamp: now(),
    trial_id: trial.trial_id,
    attempt: trial.attempt,
    scenario_id: trial.scenario_id,
    coding_agent_index: trial.coding_agent_index,
    harbor_directory: harbor,
  };
  await record(started);
  await input.onTrialStart?.(started);
  const artifacts = join(harbor, 'steps/task/artifacts');
  const agent = join(harbor, 'steps/task/agent');
  const output = join(artifacts, 'outputs/result.json');
  await promisify(execFile)(
    process.execPath,
    ['--experimental-strip-types', fixtureCli, 'get', '--output', output],
    {
      env: { PATH: '/usr/bin:/bin' },
      timeout: 5000,
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
  await mkdir(agent, { recursive: true });
  await writeFile(
    join(artifacts, 'manifest.json'),
    JSON.stringify([
      {
        source: '/workspace/outputs',
        destination: 'artifacts/outputs',
        type: 'directory',
        status: 'ok',
        service: 'main',
      },
    ]),
  );
  await writeFile(
    join(agent, 'trajectory.json'),
    JSON.stringify({
      schema_version: 'ATIF-v1.2',
      session_id: harborId,
      steps: [{ step_id: 1, source: 'agent', message: 'Wrote the requested result.' }],
    }),
  );
  // Harbor hands off the task evidence before its terminal lifecycle event.
  await input.handleRequest(
    {
      event: 'task_evidence_ready',
      harbor_trial_id: harborId,
      timestamp: now(),
      outcome: 'completed',
      step_result: { step_name: 'task', exception_info: null },
    },
    randomUUID(),
  );
  await record({
    event: 'trial_finished',
    harbor_trial_id: harborId,
    timestamp: now(),
    execution_failed: false,
  });
  return 'completed';
});
