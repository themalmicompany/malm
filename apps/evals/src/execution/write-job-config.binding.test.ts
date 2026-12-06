import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { jsonObjectSchema, parseJson } from '@malm/contracts';
import {
  enumerateTrials,
  evalConfigSchema,
  preparedEvalCandidateSchema,
  type taskEnforcementSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { writeJobConfig } from './harbor/write-job-config.ts';

const certificate =
  '-----BEGIN CERTIFICATE-----\n' + 'A'.repeat(120) + '\n-----END CERTIFICATE-----';
const config = evalConfigSchema.parse({
  name: 'Binding probe',
  evaluation_id: 'binding-probe',
  company: {
    id: 'malm',
    name: 'Malm',
    logo_url: 'https://example.com/logo.svg',
    product: { id: 'binding-probe', name: 'Binding probe' },
  },
  source: { kind: 'local', path: 'example' },
  interface: { kind: 'mcp-http', server_name: 'inventory', url: 'https://example.invalid/mcp' },
  env: { FIRST_KEY: { kind: 'env', from_env: 'FIRST_KEY' } },
  agents: [
    {
      kind: 'codex',
      model: 'gpt-5.5',
      auth: { kind: 'api-key', key_env: 'FIRST_KEY' },
    },
  ],
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: [
    {
      id: 'scenario-0',
      prompt: 'List items.',
      requirements: [
        {
          id: 'output',
          kind: 'file',
          path: '/workspace/result',
          expect: { exists: true },
        },
      ],
    },
  ],
});
const candidate = preparedEvalCandidateSchema.parse({
  kind: 'mcp-http',
  name: 'inventory',
  url: 'https://example.invalid/mcp',
  identity: { name: 'inventory' },
  inspection: { kind: 'mcp', tools: [] },
  runtime: {
    kind: 'docker',
    image: 'saved-image',
    image_id: 'sha256:' + 'a'.repeat(64),
    platform: 'linux/amd64',
    agent_installations: ['codex'],
    working_directory: '/workspace',
  },
});
const profile: z.infer<typeof taskEnforcementSchema> = {
  protocol: 'split_v1',
  effective_concurrency: 1,
  process: { cpu_millis: 500, memory_mib: 768, pids: 192 },
  main: { cpu_millis: 500, memory_mib: 1024, pids: 64 },
};

test('the assignment binding keeps the credential_env name the launcher reads', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-binding-'));
  try {
    const attempts = enumerateTrials('binding-probe', config);
    await writeJobConfig({
      directory,
      workspaceDirectory: directory,
      attempts,
      evidenceDirectory: directory,
      executionId: 'binding-probe',
      config,
      candidate,
      taskDirectories: [join(directory, 'task')],
      concurrency: 1,
      taskEnforcement: profile,
      modelCredentials: [
        {
          trial_id: 'scenario-0-coding-agent-0-repeat-1',
          attempt: 1,
          credential_env: 'TRIAL_MODEL_KEY',
          base_url: 'https://gateway.example/v1',
        },
      ],
      kubernetes: {
        kubeconfig: '/var/run/malm/kubeconfig',
        namespace: 'malm-trials',
        image: 'registry.example/malm@sha256:' + 'b'.repeat(64),
        apparmor: 'required',
        controller_managed: true,
        model_gateway: { address: '10.68.0.2', port: 8080 },
        model_ca: certificate,
      },
    });

    const assignment = jsonObjectSchema.parse(
      parseJson(await readFile(join(directory, 'malm-assignment.json'), 'utf8')),
    );
    // harbor-launcher.py reads `credential_env`; `key_env` is eval.json's
    // interface field and must never replace it in this internal assignment.
    expect(assignment['trials']).toStrictEqual([
      {
        trial_id: 'scenario-0-coding-agent-0-repeat-1',
        attempt: 1,
        scenario_id: 'scenario-0',
        coding_agent_index: 0,
        repetition: 1,
        model_credential: {
          credential_env: 'TRIAL_MODEL_KEY',
          base_url: 'https://gateway.example/v1',
        },
      },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
