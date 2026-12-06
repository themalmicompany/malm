import { expect, test, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evalConfigSchema, enumerateTrials } from '@malm/eval-contracts';
import { configureEvaluationAgent } from '../agents/configure-agent.ts';
import { config, candidate } from './rerun.fixture.ts';
import { evalMcpForwarderComposeSchema } from './proxies/forwarder-compose.schema.ts';
import { harborEvaluationJobSchema } from './harbor/schemas/harbor-evaluation-job.schema.ts';

vi.doMock('../runtime-file.ts', () => ({
  evaluationRuntimeFile: (path: string) =>
    fileURLToPath(new URL(`../../${path.replace(/\.mjs$/u, '.ts')}`, import.meta.url)),
}));
const { writeJobConfig } = await import('./harbor/write-job-config.ts');

test('all agents use native provider configuration', () => {
  expect(evalConfigSchema.parse(config)).toStrictEqual(config);
  for (const kind of ['claude', 'codex', 'opencode'] as const) {
    const agent = {
      kind,
      model: kind === 'opencode' ? 'deepseek/model' : 'model',
      auth: { kind: 'api-key' as const, key_env: 'SELECTED_KEY' },
    };
    const direct = configureEvaluationAgent(agent);
    expect(direct.agent.kwargs['direct_credential']).toStrictEqual({
      source: 'SELECTED_KEY',
      target:
        kind === 'claude'
          ? 'ANTHROPIC_API_KEY'
          : kind === 'codex'
            ? 'OPENAI_API_KEY'
            : 'DEEPSEEK_API_KEY',
    });
    expect(JSON.stringify(direct.agent).includes('http://mcp-forwarder')).toStrictEqual(false);
    expect(JSON.stringify(direct.agent).includes('ENABLE_TOOL_SEARCH')).toStrictEqual(false);
  }
});

test('direct execution omits the model sidecar but retains MCP-only authentication', async () => {
  expect.assert(candidate.kind === 'mcp-http');
  const directory = await mkdtemp(join(tmpdir(), 'direct-agents-'));
  try {
    const selected = config;
    for (const authenticated of [false, true]) {
      const task = join(directory, String(authenticated));
      await writeJobConfig({
        directory,
        workspaceDirectory: directory,
        attempts: enumerateTrials('eval-test', selected),
        evidenceDirectory: directory,
        executionId: 'eval-test',
        config: selected,
        candidate: {
          ...candidate,
          ...(authenticated ? { auth: { header: 'Authorization', key_env: 'CRM_KEY' } } : {}),
        },
        taskDirectories: [task],
      });
      const compose = evalMcpForwarderComposeSchema.parse(
        JSON.parse(await readFile(join(task, 'environment/docker-compose.yaml'), 'utf8')),
      );
      const job = harborEvaluationJobSchema.parse(
        JSON.parse(await readFile(join(directory, 'harbor-job.json'), 'utf8')),
      );
      expect(Object.keys(compose.services)).toStrictEqual(['main']);
      if (authenticated) {
        expect.assert('type' in job.environment);
        expect(job.environment.kwargs?.malm_mcp_route).toStrictEqual({
          url: candidate.url,
          header: 'Authorization',
          key_env: 'CRM_KEY',
        });
      }
      expect(job.agents.map((agent) => agent.kwargs['direct_credential'])).toStrictEqual([
        { source: 'FIRST_KEY', target: 'OPENAI_API_KEY' },
        { source: 'SECOND_KEY', target: 'ANTHROPIC_API_KEY' },
      ]);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
