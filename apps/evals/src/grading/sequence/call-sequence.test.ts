import { expect, test } from 'vitest';
import { evalScenarioSchema } from '@malm/eval-contracts';
import { gradeTrial } from '../grade-trial.ts';
import {
  cliObservationSchema,
  mcpObservationSchema,
  nativeToolObservationSchema,
  gradingObservationsSchema,
} from '../../evidence/observations.schema.ts';

const scenario = {
  id: 'workflow',
  prompt: 'Run onboarding.',
  requirements: [
    { id: 'init', kind: 'mcp', match: { tool: 'init' }, expect: { success: true } },
    { id: 'execute', kind: 'mcp', match: { tool: 'execute' }, expect: { success: true } },
    { id: 'onboarding', kind: 'sequence', steps: ['init', 'execute'] },
  ],
};
const evidence = [{ path: 'trace.json', pointer: '/steps' }];
const call = (
  id: string,
  tool: string,
  started: number,
  completed: number | null,
  success = true,
  scope = 'trace.json',
) => ({
  id,
  tool,
  server: 'example',
  arguments: {},
  output: {},
  text_output: '{}',
  output_complete: true,
  json_valid: true,
  success,
  evidence,
  ordering: [{ scope, basis: 'trace', started, completed, evidence }],
});

test('grades complete sequences, retries, reverse order and ambiguous evidence', () => {
  const cases = [
    {
      name: 'ordered',
      calls: [call('a', 'init', 0, 1), call('b', 'execute', 2, 3)],
      coverage: 'complete',
      verdict: 'pass',
      matched: ['a', 'b'],
    },
    {
      name: 'retry',
      calls: [
        call('early', 'execute', 0, 1),
        call('a', 'init', 2, 3),
        call('failed', 'execute', 4, 5, false),
        call('b', 'execute', 6, 7),
      ],
      coverage: 'complete',
      verdict: 'pass',
      matched: ['a', 'b'],
    },
    {
      name: 'reverse',
      calls: [call('b', 'execute', 0, 1), call('a', 'init', 2, 3)],
      coverage: 'complete',
      verdict: 'fail',
      matched: ['a'],
    },
    {
      name: 'same batch',
      calls: [call('a', 'init', 0, 1), call('b', 'execute', 0, 1)],
      coverage: 'complete',
      verdict: 'ungradable',
      matched: ['a'],
    },
    {
      name: 'missing completion',
      calls: [call('a', 'init', 0, null), call('b', 'execute', 2, 3)],
      coverage: 'complete',
      verdict: 'ungradable',
      matched: ['a'],
    },
    {
      name: 'different scopes',
      calls: [call('a', 'init', 0, 1), call('b', 'execute', 2, 3, true, 'other.json')],
      coverage: 'complete',
      verdict: 'ungradable',
      matched: ['a'],
    },
    {
      name: 'partial reversed',
      calls: [call('b', 'execute', 0, 1), call('a', 'init', 2, 3)],
      coverage: 'partial',
      verdict: 'ungradable',
      matched: ['a'],
    },
    {
      name: 'partial proven',
      calls: [call('a', 'init', 0, 1), call('b', 'execute', 2, 3)],
      coverage: 'partial',
      verdict: 'pass',
      matched: ['a', 'b'],
    },
    {
      name: 'tied clock',
      calls: [call('a', 'init', 0, 1), call('b', 'execute', 1, 2)].map((entry) => ({
        ...entry,
        ordering: entry.ordering.map((position) => ({ ...position, basis: 'clock' })),
      })),
      coverage: 'complete',
      verdict: 'ungradable',
      matched: ['a'],
    },
    {
      name: 'overlapping clock',
      calls: [call('a', 'init', 0, 3), call('b', 'execute', 2, 4)].map((entry) => ({
        ...entry,
        ordering: entry.ordering.map((position) => ({ ...position, basis: 'clock' })),
      })),
      coverage: 'complete',
      verdict: 'fail',
      matched: ['a'],
    },
    {
      name: 'missing call',
      calls: [call('a', 'init', 0, 1)],
      coverage: 'complete',
      verdict: 'fail',
      matched: ['a'],
    },
    {
      name: 'old evidence',
      calls: [call('a', 'init', 0, 1), call('b', 'execute', 2, 3)].map((entry) => {
        const retained = mcpObservationSchema.parse(entry);
        delete retained.ordering;
        return retained;
      }),
      coverage: 'complete',
      verdict: 'ungradable',
      matched: ['a'],
    },
  ];
  for (const entry of cases) {
    const observations = gradingObservationsSchema.parse({
      shell: [],
      cli: [],
      mcp: entry.calls,
      files: [],
      call_coverage: entry.coverage,
      call_count_evidence: evidence,
      limitations: [],
    });
    const result = gradeTrial('run', 'trial', evalScenarioSchema.parse(scenario), observations);
    const finding = result.grade.checks.findings.at(-1);
    expect.assert(finding);
    expect(finding, entry.name).toStrictEqual({
      requirement_id: 'onboarding',
      verdict: entry.verdict,
      explanation:
        entry.verdict === 'pass'
          ? 'Successful calls satisfy init → execute; each finishes before the next starts. Intervening calls and retries are allowed.'
          : entry.verdict === 'fail'
            ? 'No successful chain satisfies init → execute in the complete retained evidence. Step execute could not follow the proven prefix; it is missing, failed, or ran out of order.'
            : 'Cannot establish init → execute. Call results or ordering evidence are missing, ambiguous, overlapping in a trace batch, or belong to different sources.',
      observation: {
        steps: ['init', 'execute'],
        matched_calls: entry.matched.map((id, index) => ({
          requirement_id: index === 0 ? 'init' : 'execute',
          kind: 'mcp',
          call_id: id,
        })),
        blocked_step: entry.verdict === 'pass' ? null : 'execute',
      },
      evidence,
    });
  }
});

test('mixed interfaces share the same grader and require a common ordering scope', () => {
  const mixedScenario = evalScenarioSchema.parse({
    ...scenario,
    requirements: [
      {
        id: 'init',
        kind: 'cli',
        match: { any_of: [{ prefix: ['example', 'init'] }] },
        expect: { exit_code: 0 },
      },
      ...scenario.requirements.slice(1),
    ],
  });
  for (const scope of ['trace.json', 'cli-recorder']) {
    const init = {
      ...call('a', 'init', 0, 1, true, scope),
      source: 'recorder',
      shell_call_id: null,
      source_start: 0,
      source_end: 0,
      command: ['example', 'init'],
      exit_code: 0,
      execution: { status: 'known' },
      exit_attribution: { status: 'known' },
      output_attribution: { status: 'known' },
    };
    const cli = cliObservationSchema.strip().parse(init);
    const observations = gradingObservationsSchema.parse({
      shell: [],
      cli: [cli],
      mcp: [call('b', 'execute', 2, 3)],
      files: [],
      call_coverage: 'complete',
      call_count_evidence: evidence,
      limitations: [],
    });
    const finding = gradeTrial(
      'run',
      'trial',
      mixedScenario,
      observations,
    ).grade.checks.findings.at(-1);
    expect(finding?.verdict).toStrictEqual(scope === 'trace.json' ? 'pass' : 'ungradable');
  }
  const nativeScenario = evalScenarioSchema.parse({
    ...scenario,
    requirements: [
      { id: 'init', kind: 'tool', match: { tool: 'init' }, expect: { success: true } },
      ...scenario.requirements.slice(1),
    ],
  });
  const native = nativeToolObservationSchema.strip().parse(call('a', 'init', 0, 1));
  const nativeResult = gradeTrial(
    'run',
    'trial',
    nativeScenario,
    gradingObservationsSchema.parse({
      shell: [],
      cli: [],
      mcp: [call('b', 'execute', 2, 3)],
      native_tools: [native],
      files: [],
      call_coverage: 'complete',
      call_count_evidence: evidence,
      limitations: [],
    }),
  );
  expect(nativeResult.result).toStrictEqual('passed');
});
