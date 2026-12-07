import { expect, test, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  enumerateTrials,
  evalConfigSchema,
  kubernetesEnvironmentSchema,
  preparedEvalCandidateSchema,
  type taskEnforcementSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { config, candidate } from './rerun.fixture.ts';
import { harborEvaluationJobSchema } from './harbor/schemas/harbor-evaluation-job.schema.ts';

vi.doMock('../runtime-file.ts', () => ({
  evaluationRuntimeFile: (path: string) =>
    fileURLToPath(new URL(`../${path.replace(/\.mjs$/u, '.ts')}`, import.meta.url)),
}));
const { writeJobConfig } = await import('./harbor/write-job-config.ts');
const { writeScenarioTasks } = await import('./harbor/write-scenario-tasks.ts');

const SECRET = 'lin_api_SECRET_VALUE';
const url = 'https://mcp.linear.app/mcp';
const auth = { header: 'Authorization', key_env: 'LINEAR_KEY', prefix: 'Bearer ' };
const [codex] = config.agents;
const [scenario] = config.scenarios;
if (!codex || !scenario) {
  throw new Error('The shared fixture requires at least one agent and scenario.');
}
const httpConfig = evalConfigSchema.parse({
  ...config,
  evaluation_id: 'header-auth',
  source: undefined,
  interface: { kind: 'mcp-http', server_name: 'linear', url, auth },
  agents: [codex],
  env: {
    FIRST_KEY: { kind: 'env', from_env: 'FIRST_KEY' },
    LINEAR_KEY: { kind: 'env', from_env: 'LINEAR_KEY' },
  },
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: [scenario],
});
const httpCandidate = preparedEvalCandidateSchema.parse({
  kind: 'mcp-http',
  name: 'linear',
  url,
  auth,
  identity: { name: 'linear' },
  inspection: { kind: 'mcp', tools: [] },
  runtime: candidate.runtime,
});
const profile: z.infer<typeof taskEnforcementSchema> = {
  protocol: 'split_v1',
  effective_concurrency: 1,
  process: { cpu_millis: 500, memory_mib: 768, pids: 192 },
  main: { cpu_millis: 500, memory_mib: 1024, pids: 64 },
};

test('a Kubernetes MCP trial sends its auth header from the agent, not through a forwarder', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kubernetes-mcp-header-auth-'));
  try {
    const taskDirectories = await writeScenarioTasks({
      directory,
      evaluationDirectory: directory,
      preparationEvidenceDirectory: join(directory, 'evidence'),
      config: httpConfig,
      candidate: httpCandidate,
      directMcp: true,
    });
    await writeJobConfig({
      directory,
      workspaceDirectory: directory,
      attempts: enumerateTrials('header-auth', httpConfig),
      evidenceDirectory: directory,
      executionId: 'header-auth',
      config: httpConfig,
      candidate: httpCandidate,
      taskDirectories,
      taskEnforcement: profile,
      kubernetes: kubernetesEnvironmentSchema.parse({
        kubeconfig: '/var/run/malm/kubeconfig',
        namespace: 'malm-rehearsal',
        image: `registry.example/malm@sha256:${'a'.repeat(64)}`,
        apparmor: 'required',
      }),
    });
    const saved = await readFile(join(directory, 'harbor-job.json'), 'utf8');
    const job = harborEvaluationJobSchema.parse(JSON.parse(saved));
    if (!('import_path' in job.environment)) {
      throw new Error('Expected a Kubernetes environment.');
    }
    expect(job.agents.map((agent) => agent.kwargs['mcp_http_auth'])).toStrictEqual([auth]);
    expect(job.environment.kwargs.malm_kubernetes.candidate_env).toStrictEqual(['LINEAR_KEY']);
    expect(saved).not.toContain(SECRET);
    expect(saved).not.toContain('malm_mcp_route');
    const [task] = taskDirectories;
    expect.assert(task);
    const toml = await readFile(join(task, 'task.toml'), 'utf8');
    expect(toml).toContain(`url = "${url}"`);
    expect(toml).not.toContain('127.0.0.1:8788');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the Docker path keeps routing authenticated MCP through its forwarder', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kubernetes-mcp-header-auth-'));
  try {
    const [task] = await writeScenarioTasks({
      directory,
      evaluationDirectory: directory,
      preparationEvidenceDirectory: join(directory, 'evidence'),
      config: httpConfig,
      candidate: httpCandidate,
    });
    expect.assert(task);
    expect(await readFile(join(task, 'task.toml'), 'utf8')).toContain(
      'url = "http://127.0.0.1:8788/mcp"',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
