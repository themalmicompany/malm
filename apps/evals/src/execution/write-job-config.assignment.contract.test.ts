import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  enumerateTrials,
  evalConfigSchema,
  preparedEvalCandidateSchema,
  type taskEnforcementSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { writeJobConfig } from './harbor/write-job-config.ts';

const fixtures = join(import.meta.dirname, '../../../../fixtures/local-eval-run');
const contract = join(import.meta.dirname, './harbor/tests/fixtures/semver-pass-assignment.json');
const profile: z.infer<typeof taskEnforcementSchema> = {
  protocol: 'split_v1',
  effective_concurrency: 1,
  process: { cpu_millis: 500, memory_mib: 768, pids: 192 },
  main: { cpu_millis: 500, memory_mib: 1024, pids: 64 },
};

// The Python launcher reads this file in `harbor-assignment.py`. Its own test
// parses the same fixture, so a renamed field fails on both sides of the seam.
test('the assignment writer keeps the shape the Harbor launcher reads', async () => {
  const config = evalConfigSchema.parse(
    JSON.parse(await readFile(join(fixtures, 'semver-pass/eval.json'), 'utf8')),
  );
  const candidate = preparedEvalCandidateSchema.parse({
    kind: 'mcp-http',
    name: 'semver',
    url: 'https://example.invalid/mcp',
    identity: { name: 'semver' },
    inspection: { kind: 'mcp', tools: [] },
    runtime: {
      kind: 'docker',
      image: 'saved-image',
      image_id: 'sha256:' + 'a'.repeat(64),
      platform: 'linux/arm64',
      agent_installations: ['claude'],
      working_directory: '/workspace',
    },
  });
  const directory = await mkdtemp(join(tmpdir(), 'malm-assignment-contract-'));
  try {
    const attempts = enumerateTrials(config.evaluation_id, config);
    const attempt = attempts[0];
    if (!attempt) {
      throw new Error('The semver-pass fixture must enumerate one trial.');
    }
    const task = join(directory, 'tasks', config.scenarios[0]?.id ?? 'task');
    await mkdir(task, { recursive: true });
    await writeJobConfig({
      directory,
      workspaceDirectory: '/malm/workspace',
      attempts,
      evidenceDirectory: join(directory, 'evidence'),
      executionId: config.evaluation_id,
      config,
      candidate,
      taskDirectories: [task],
      concurrency: 1,
      taskEnforcement: profile,
      modelCredentials: [
        {
          trial_id: attempt.trial_id,
          attempt: attempt.attempt,
          credential_env: 'TRIAL_MODEL_KEY',
          base_url: 'https://gateway.example/v1',
        },
      ],
      kubernetes: {
        kubeconfig: '/var/run/malm/kubeconfig',
        namespace: 'malm-rehearsal',
        image: 'registry.example/malm@sha256:' + 'c'.repeat(64),
        apparmor: 'required',
        controller_managed: true,
      },
    });

    expect(
      JSON.parse(await readFile(join(directory, 'malm-assignment.json'), 'utf8')),
    ).toStrictEqual(JSON.parse(await readFile(contract, 'utf8')));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
