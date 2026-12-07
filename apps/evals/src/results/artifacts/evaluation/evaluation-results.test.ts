import { parseJson } from '@malm/contracts';
import { evaluationTraceArtifactSchema } from '@malm/eval-contracts';
import { reportPointerSchema } from '../../html/state/report-state.schema.ts';
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import * as credentials from '../../../credentials.ts';
import { evaluationResults } from './evaluation-results.fixture.ts';
import { toEvaluationResultsArtifact } from './evaluation-results.ts';
import {
  writeResultArtifacts,
  writeResultArtifactsFromResults,
} from '../../write-result-artifacts.ts';

test('result finalization writes matching HTML and JSON artifacts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-result-artifacts-'));
  try {
    const input = evaluationResults();
    const execution = input.executions[0];
    expect.assert(execution);
    execution.directory = root;
    execution.report = { status: 'missing', path: join(root, 'results/report.html') };
    const trial = execution.trials[0];
    expect.assert(trial);
    trial.evidence.harbor = {
      status: 'available',
      result: 'harbor/result.json',
      reason: null,
      failure: null,
      task_history: {
        status: 'available',
        path: 'harbor/trajectory.json',
        reason: null,
      },
      warnings: [],
      steps: { task: null, debrief: null },
      references: {},
      coverage: { taskArtifacts: 'available', debriefArtifacts: 'available' },
      artifacts: [],
    };
    await mkdir(join(root, 'harbor'));
    await writeFile(
      join(root, 'harbor/trajectory.json'),
      JSON.stringify({
        schema_version: '1',
        session_id: 'private-session',
        steps: [{ step_id: 1, source: 'agent', message: 'Listed inventory.' }],
      }),
    );
    await writeFile(
      join(root, 'execution.json'),
      JSON.stringify({
        config: {
          agents: [
            {
              kind: 'codex',
              model: 'test/model',
              auth: { kind: 'api-key', key_env: 'TEST_MODEL_KEY' },
            },
          ],
        },
      }),
    );

    const artifacts = await writeResultArtifactsFromResults(input, '2026-09-22T10:03:00.000Z');
    const { revision } = reportPointerSchema.parse(
      parseJson(await readFile(join(root, 'results/current.json'), 'utf8')),
    );
    const revisionDirectory = join(root, 'results/revisions', revision);

    expect(artifacts).toStrictEqual({
      report: {
        status: 'available',
        path: join(revisionDirectory, 'report.html'),
        generated_at: '2026-09-22T10:03:00.000Z',
      },
      results: {
        status: 'available',
        path: join(revisionDirectory, 'results.json'),
        generated_at: '2026-09-22T10:03:00.000Z',
      },
    });
    const artifact = parseJson(await readFile(artifacts.results.path, 'utf8'));
    const tracePath = join(revisionDirectory, 'traces/scenario-0-coding-agent-0-repeat-1.json');
    expect(artifact).toStrictEqual(
      toEvaluationResultsArtifact(
        input,
        '2026-09-22T10:03:00.000Z',
        new Map([
          ['scenario-0-coding-agent-0-repeat-1', 'traces/scenario-0-coding-agent-0-repeat-1.json'],
        ]),
      ),
    );
    expect(parseJson(await readFile(tracePath, 'utf8'))).toStrictEqual({
      schema_version: '0.2.0',
      generated_at: '2026-09-22T10:03:00.000Z',
      evaluation_id: 'inventory-cli-workflows',
      execution_id: 'eval-test',
      trial_id: 'scenario-0-coding-agent-0-repeat-1',
      attempt: 1,
      scenario_id: 'list-items',
      environment: { working_directory: '/workspace' },
      steps: [
        {
          step_id: 1,
          source: 'agent',
          message: { kind: 'markdown', value: 'Listed inventory.', truncated: false },
          tool_calls: [],
          outputs: [],
        },
      ],
      truncated: false,
    });
    expect(await readFile(artifacts.report.path, 'utf8')).toMatch(
      /<title>Inventory evaluation — eval-test<\/title>/u,
    );
    expect((await readdir(revisionDirectory)).sort()).toStrictEqual([
      'manifest.json',
      'report-state.json',
      'report.html',
      'results.json',
      'traces',
    ]);
    const before = await Promise.all(
      ['report.html', 'results.json', 'manifest.json'].map((file) =>
        readFile(join(revisionDirectory, file), 'utf8'),
      ),
    );
    const lookup = vi
      .spyOn(credentials, 'resolvePublicRedactionSecrets')
      .mockRejectedValue(new Error('Current credentials must not be read during pinned replay.'));
    try {
      const next = await writeResultArtifactsFromResults(input, '2026-09-22T10:04:00.000Z', {
        secrets: ['Listed inventory.'],
      });
      expect({
        report: next.report.status,
        results: next.results.status,
        lookups: lookup.mock.calls,
      }).toStrictEqual({ report: 'available', results: 'available', lookups: [] });
      const replay = await Promise.all(
        [
          next.report.path,
          join(next.report.path, '../traces/scenario-0-coding-agent-0-repeat-1.json'),
        ].map((path) => readFile(path, 'utf8')),
      );
      for (const content of replay) {
        expect(content).toMatch(/REDACTED/u);
        expect(content).not.toMatch(/Listed inventory\./u);
      }
      expect(next.report.path).not.toBe(artifacts.report.path);
      const retained = evaluationTraceArtifactSchema.parse(
        parseJson(
          await readFile(
            join(next.report.path, '../traces/scenario-0-coding-agent-0-repeat-1.json'),
            'utf8',
          ),
        ),
      );
      const currentPointer = await readFile(join(root, 'results/current.json'));
      await rm(join(root, 'harbor'), { recursive: true });
      const offline = await writeResultArtifactsFromResults(input, '2026-09-22T10:05:00.000Z', {
        secrets: [],
        retainedTraces: [retained],
        revision: '026a201b-734d-4883-9a57-1fbf80e0f90a',
        promote: false,
      });
      expect({
        report: offline.report.status,
        results: offline.results.status,
        lookups: lookup.mock.calls,
      }).toStrictEqual({ report: 'available', results: 'available', lookups: [] });
      const offlineHtml = await readFile(offline.report.path, 'utf8');
      expect(offlineHtml).toMatch(/REDACTED/u);
      expect(offlineHtml).not.toMatch(/Trace unavailable|Listed inventory\./u);
      expect(await readFile(join(root, 'results/current.json'))).toStrictEqual(currentPointer);
      expect(
        parseJson(
          await readFile(
            join(offline.report.path, '../traces/scenario-0-coding-agent-0-repeat-1.json'),
            'utf8',
          ),
        ),
      ).toStrictEqual(retained);
    } finally {
      lookup.mockRestore();
    }
    expect(
      await Promise.all(
        ['report.html', 'results.json', 'manifest.json'].map((file) =>
          readFile(join(revisionDirectory, file), 'utf8'),
        ),
      ),
    ).toStrictEqual(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a trial log with a Claude setup token is redacted in the written result artifacts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-result-token-'));
  try {
    const token = `sk-ant-oat01-${'a'.repeat(80)}-sentinel`;
    const input = evaluationResults();
    const execution = input.executions[0];
    expect.assert(execution);
    execution.directory = root;
    execution.report = { status: 'missing', path: join(root, 'results/report.html') };
    const trial = execution.trials[0];
    expect.assert(trial);
    trial.evidence.harbor = {
      status: 'available',
      result: 'harbor/result.json',
      reason: null,
      failure: null,
      task_history: {
        status: 'available',
        path: 'harbor/trajectory.json',
        reason: null,
      },
      warnings: [],
      steps: { task: null, debrief: null },
      references: {},
      coverage: { taskArtifacts: 'available', debriefArtifacts: 'available' },
      artifacts: [],
    };
    await mkdir(join(root, 'harbor'));
    await writeFile(
      join(root, 'harbor/trajectory.json'),
      JSON.stringify({
        schema_version: '1',
        session_id: 'private-session',
        steps: [
          {
            step_id: 1,
            source: 'agent',
            message: `Provider rejected the setup token ${token} and stopped.`,
          },
        ],
      }),
    );

    const artifacts = await writeResultArtifactsFromResults(input, '2026-09-22T10:03:00.000Z', {
      secrets: [],
    });
    expect({ report: artifacts.report.status, results: artifacts.results.status }).toStrictEqual({
      report: 'available',
      results: 'available',
    });
    const tracePath = join(
      artifacts.report.path,
      '../traces/scenario-0-coding-agent-0-repeat-1.json',
    );
    const written = await Promise.all(
      [artifacts.report.path, artifacts.results.path, tracePath].map((path) =>
        readFile(path, 'utf8'),
      ),
    );
    for (const content of written) {
      expect(content).not.toContain(token);
    }
    expect(await readFile(tracePath, 'utf8')).toContain('[REDACTED]');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('missing saved results return artifact failures without creating a phantom execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-missing-result-artifacts-'));
  const previous = process.env['MALM_HOME'];
  process.env['MALM_HOME'] = root;
  try {
    const artifacts = await writeResultArtifacts('missing-evaluation', 'eval-missing');

    expect(artifacts).toStrictEqual({
      report: {
        status: 'failed',
        path: join(
          root,
          'evaluations/missing-evaluation/executions/eval-missing/results/report.html',
        ),
        message:
          'Result artifact generation failed while reading saved results for eval-missing. Saved execution and grades are unchanged.',
        hint: 'Check that the saved execution exists and is readable, then retry result generation; no agent execution is needed.',
      },
      results: {
        status: 'failed',
        path: join(
          root,
          'evaluations/missing-evaluation/executions/eval-missing/results/results.json',
        ),
        message:
          'Result artifact generation failed while reading saved results for eval-missing. Saved execution and grades are unchanged.',
        hint: 'Check that the saved execution exists and is readable, then retry result generation; no agent execution is needed.',
      },
    });
    await expect(
      access(join(root, 'evaluations/missing-evaluation/executions/eval-missing')),
    ).rejects.toThrow(/ENOENT/u);
  } finally {
    if (previous === undefined) {
      delete process.env['MALM_HOME'];
    } else {
      process.env['MALM_HOME'] = previous;
    }
    await rm(root, { recursive: true, force: true });
  }
});
