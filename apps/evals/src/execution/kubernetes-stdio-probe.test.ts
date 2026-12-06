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
  type PreparedEvalCandidate,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { config, candidate } from './rerun.fixture.ts';
import { harborEvaluationJobSchema } from './harbor/schemas/harbor-evaluation-job.schema.ts';

vi.doMock('../runtime-file.ts', () => ({
  evaluationRuntimeFile: (path: string) =>
    fileURLToPath(new URL(`../../${path.replace(/\.mjs$/u, '.ts')}`, import.meta.url)),
}));
const { writeJobConfig } = await import('./harbor/write-job-config.ts');

const [codex] = config.agents;
const [scenario] = config.scenarios;
if (!codex || !scenario) {
  throw new Error('The shared fixture requires at least one agent and scenario.');
}
const stdioConfig = evalConfigSchema.parse({
  ...config,
  evaluation_id: 'stdio-probe',
  source: { kind: 'npm', package: 'inventory-mcp', version: '1.0.0' },
  interface: {
    kind: 'mcp-stdio',
    server_name: 'inventory',
    command: 'inventory-mcp',
    args: ['--stdio'],
  },
  agents: [codex],
  env: { FIRST_KEY: { kind: 'env', from_env: 'FIRST_KEY' } },
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: [scenario],
});
const stdioCandidate = preparedEvalCandidateSchema.parse({
  kind: 'mcp-stdio',
  name: 'inventory',
  command: 'inventory-mcp',
  args: ['--stdio', '--label', 'two words'],
  identity: { name: 'inventory' },
  inspection: { kind: 'mcp', tools: [] },
  runtime: candidate.runtime,
});
const profile: z.infer<typeof taskEnforcementSchema> = {
  protocol: 'split_v1',
  effective_concurrency: 1,
  process: { cpu_millis: 500, memory_mib: 768, pids: 192 },
  main: { cpu_millis: 500, memory_mib: 1024, pids: 64 },
};

const writeJob = async (directory: string, prepared: PreparedEvalCandidate) => {
  await writeJobConfig({
    directory,
    workspaceDirectory: directory,
    attempts: enumerateTrials('stdio-probe', stdioConfig),
    evidenceDirectory: directory,
    executionId: 'stdio-probe',
    config: stdioConfig,
    candidate: prepared,
    taskDirectories: [join(directory, 'task')],
    taskEnforcement: profile,
    kubernetes: {
      kubeconfig: '/var/run/malm/kubeconfig',
      namespace: 'malm-rehearsal',
      image: `registry.example/malm@sha256:${'a'.repeat(64)}`,
      apparmor: 'required' as const,
    },
  });
  return harborEvaluationJobSchema.parse(
    JSON.parse(await readFile(join(directory, 'harbor-job.json'), 'utf8')),
  );
};

test('a Kubernetes stdio MCP trial carries its exact readiness probe', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kubernetes-stdio-probe-'));
  try {
    const job = await writeJob(directory, stdioCandidate);
    if (!('import_path' in job.environment)) {
      throw new Error('Expected a Kubernetes environment.');
    }
    expect(job.environment.kwargs.malm_kubernetes.stdio_probe).toStrictEqual({
      command: 'inventory-mcp',
      args: ['--stdio', '--label', 'two words'],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a non-stdio Kubernetes trial carries no readiness probe', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kubernetes-stdio-probe-'));
  try {
    const job = await writeJob(
      directory,
      preparedEvalCandidateSchema.parse({
        kind: 'mcp-http',
        name: 'inventory',
        url: 'https://example.invalid/mcp',
        identity: { name: 'inventory' },
        inspection: { kind: 'mcp', tools: [] },
        runtime: candidate.runtime,
      }),
    );
    if (!('import_path' in job.environment)) {
      throw new Error('Expected a Kubernetes environment.');
    }
    expect('stdio_probe' in job.environment.kwargs.malm_kubernetes).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a reviewer Kubernetes environment never accepts a readiness probe', () => {
  const reviewer = {
    kubeconfig: '/var/run/malm/kubeconfig',
    namespace: 'malm-rehearsal',
    image: `registry.example/malm@sha256:${'a'.repeat(64)}`,
    purpose: 'reviewer' as const,
    resources: {
      cpu_millis: 2000,
      cpu_request_millis: 1000,
      memory_mib: 2048,
      pids: 64,
    },
    stdio_probe: { command: 'inventory-mcp', args: ['--stdio', '--label', 'two words'] },
  };
  expect(kubernetesEnvironmentSchema.safeParse(reviewer).success).toBe(false);
  expect(
    kubernetesEnvironmentSchema.safeParse({ ...reviewer, stdio_probe: undefined }).success,
  ).toBe(true);
});
