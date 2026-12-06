import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { checkFindingSchema, evalRequirementSchema } from '@malm/eval-contracts';
import { gradingObservationsSchema } from '../../evidence/observations.schema.ts';
import { readCliInvocations } from '../../evidence/cli-recorder/read-cli-invocations.ts';
import { checkCommandResult } from './check-command-result.ts';

test('missing CLI invocations retain the inspected ledger as evidence', () => {
  const requirement = {
    id: 'logs',
    kind: 'cli' as const,
    match: { any_of: [{ prefix: ['railway', 'logs'] }] },
    expect: { exit_code: 0 },
  };
  for (const coverage of ['complete', 'partial'] as const) {
    const evidence = [{ path: 'steps/task/agent/trajectory.json', pointer: '/steps' }];
    const finding = checkCommandResult(
      requirement,
      [requirement],
      gradingObservationsSchema.parse({
        shell: [],
        cli: [],
        mcp: [],
        files: [],
        call_coverage: coverage,
        call_count_evidence: evidence,
        limitations: [],
      }),
    );
    expect(checkFindingSchema.parse(finding)).toStrictEqual({
      requirement_id: 'logs',
      verdict: coverage === 'complete' ? 'fail' : 'ungradable',
      observation: { attempts: [], observed_commands: [] },
      explanation:
        coverage === 'complete'
          ? 'No invocation in the complete retained call evidence matched the configured requirement. This grades the requirement, not the overall task outcome.'
          : 'No matching invocation was recorded, but call evidence is incomplete. Missing evidence could change this result.',
      evidence,
    });
  }
});

test.each([
  {
    name: 'stderr build error',
    stdout: '',
    stderr: 'ERR_BUILD\n',
    exit: 1,
    fields: false,
    requireZero: false,
    verdict: 'pass',
  },
  {
    name: 'stdout JSON with stderr diagnostics',
    stdout: '{"state":"READY"}',
    stderr: 'ERR_BUILD\n',
    exit: 0,
    fields: true,
    requireZero: false,
    verdict: 'pass',
  },
  {
    name: 'different error',
    stdout: '',
    stderr: 'ERR_OTHER\n',
    exit: 1,
    fields: false,
    requireZero: false,
    verdict: 'fail',
  },
  {
    name: 'missing stderr',
    stdout: '{"state":"READY"}',
    stderr: null,
    exit: 0,
    fields: true,
    requireZero: false,
    verdict: 'ungradable',
  },
  {
    name: 'explicit successful-exit requirement',
    stdout: '',
    stderr: 'ERR_BUILD\n',
    exit: 1,
    fields: false,
    requireZero: true,
    verdict: 'fail',
  },
])('recorded CLI text grading: $name', async (sample) => {
  const root = await mkdtemp(join(tmpdir(), 'malm-stream-grading-'));
  const id = '00000000-0000-4000-8000-000000000001';
  try {
    await mkdir(join(root, 'cli'));
    await writeFile(
      join(root, `cli/${id}.json`),
      JSON.stringify({
        id,
        command: ['example', 'inspect', '--logs'],
        cwd: '/work',
        started_at: '2026-10-24T12:00:00.000Z',
        finished_at: '2026-10-24T12:00:01.000Z',
        pid: 1,
        exit_code: sample.exit,
        signal: null,
        error: null,
      }),
    );
    await writeFile(join(root, `cli/${id}.stdout`), sample.stdout);
    if (sample.stderr !== null) {
      await writeFile(join(root, `cli/${id}.stderr`), sample.stderr);
    }
    const recorded = await readCliInvocations(root, 'cli', 'example', false);
    const requirement = evalRequirementSchema.parse({
      id: 'logs',
      kind: 'cli',
      match: { any_of: [{ prefix: ['example', 'inspect'], flags: ['--logs'] }] },
      expect: {
        output_contains: ['ERR_BUILD'],
        ...(sample.fields ? { output: [{ kind: 'equals', path: ['state'], value: 'READY' }] } : {}),
        ...(sample.requireZero ? { exit_code: 0 } : {}),
      },
    });
    if (requirement.kind !== 'cli') {
      throw new Error('Expected CLI requirement');
    }
    const observations = gradingObservationsSchema.parse({
      shell: [],
      cli: recorded?.calls,
      mcp: [],
      files: [],
      call_coverage: recorded?.coverage,
      call_count_evidence: [{ path: 'cli' }],
      limitations: [],
    });
    const finding = checkCommandResult(requirement, [requirement], observations);
    expect({
      verdict: finding.verdict,
      output: observations.cli[0]?.output,
      json_valid: observations.cli[0]?.json_valid,
      output_complete: observations.cli[0]?.output_complete,
      coverage: recorded?.coverage,
    }).toStrictEqual({
      verdict: sample.verdict,
      output: sample.fields ? { state: 'READY' } : '',
      json_valid: sample.fields,
      output_complete: true,
      coverage: sample.stderr === null ? 'partial' : 'complete',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
