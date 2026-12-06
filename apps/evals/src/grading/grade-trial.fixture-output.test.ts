import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { evalConfigSchema } from '@malm/eval-contracts';
import {
  gradingObservationsSchema,
  type GradingObservations,
} from '../evidence/observations.schema.ts';
import { gradeTrial } from './grade-trial.ts';

const execute = promisify(execFile);
const fixtures = join(import.meta.dirname, '../../../../fixtures/local-eval-run');

const readFixture = async (variant: 'pass' | 'fail') =>
  evalConfigSchema.parse(JSON.parse(await readFile(join(fixtures, variant, 'eval.json'), 'utf8')));

const recorded = (text: string): GradingObservations =>
  gradingObservationsSchema.parse({
    shell: [],
    cli: [
      {
        id: 'invocation-1',
        source: 'recorder',
        shell_call_id: null,
        command: ['malm-local-fixture'],
        arguments: [],
        output: text,
        text_output: text,
        output_complete: true,
        json_valid: false,
        exit_code: 0,
        source_start: 0,
        source_end: 1,
        execution: { status: 'known' },
        exit_attribution: { status: 'known' },
        output_attribution: { status: 'known' },
        evidence: [{ path: 'steps/task/agent/cli-invocations/invocation.json' }],
      },
    ],
    mcp: [],
    files: [],
    call_coverage: 'complete',
    call_count_evidence: [{ path: 'steps/task/agent/trajectory.json' }],
    limitations: [],
  });

test.each([
  { variant: 'pass' as const, verdict: 'pass' as const },
  { variant: 'fail' as const, verdict: 'fail' as const },
])('the $variant fixture grades from its CLI output', async ({ variant, verdict }) => {
  const config = await readFixture(variant);
  const scenario = config.scenarios[0];
  if (!scenario) {
    throw new Error(`The ${variant} fixture has no scenario.`);
  }
  const output = await execute(process.execPath, [join(fixtures, variant, 'project', 'index.js')]);
  expect(output.stderr).toStrictEqual('');
  const graded = gradeTrial(
    config.evaluation_id,
    'scenario-1-coding-agent-1-repeat-1',
    scenario,
    recorded(output.stdout),
  );
  expect(graded.result).toStrictEqual(verdict === 'pass' ? 'passed' : 'failed');
  expect(graded.grade.checks.findings).toStrictEqual([
    {
      requirement_id: 'fixture-output',
      verdict,
      observation: {
        attempts: [
          {
            verdict,
            observation: {
              command: ['malm-local-fixture'],
              shell_call_id: null,
              execution: { status: 'known' },
              exit_code: 0,
              exit_attribution: { status: 'known' },
              output: output.stdout,
              output_attribution: { status: 'known' },
            },
            explanation: `Expected exit 0; recorded 0. Expected output to contain "ok".`,
          },
        ],
        observed_commands: [],
      },
      explanation:
        verdict === 'pass'
          ? 'Matching attempt 1 of 1 satisfies every expectation. Other attempts remain visible and count toward effort.'
          : 'Every matching invocation in the complete retained call evidence failed at least one expectation.',
      evidence: [{ path: 'steps/task/agent/cli-invocations/invocation.json' }],
    },
  ]);
});
