import { expect, test } from 'vitest';
import type { EvalRequirement } from '@malm/eval-contracts';
import {
  gradingObservationsSchema,
  type CliObservation,
} from '../../evidence/observations.schema.ts';
import { compareJsonFields } from './compare-json-fields.ts';
import type { ValueMatcherShape } from './types/grading-types.schema.ts';
import { resolveExpectedField, selectCallObservation } from './select-call-observation.ts';

type CliRequirement = Extract<EvalRequirement, { kind: 'cli' }>;

const call = (
  id: string,
  command: string[],
  over: Partial<CliObservation> = {},
): CliObservation => ({
  id,
  arguments: {},
  output: {},
  output_complete: true,
  json_valid: true,
  evidence: [{ path: `calls/${id}.json`, pointer: '/' }],
  source: 'recorder',
  shell_call_id: null,
  source_start: 0,
  source_end: 0,
  command,
  execution: { status: 'known' },
  exit_attribution: { status: 'known' },
  output_attribution: { status: 'known' },
  exit_code: 0,
  ...over,
});

const observe = (cli: CliObservation[]) =>
  gradingObservationsSchema.parse({
    shell: [],
    cli,
    mcp: [],
    files: [],
    call_coverage: 'complete',
    call_count_evidence: [],
    limitations: [],
  });

const create: CliRequirement = {
  id: 'create',
  kind: 'cli',
  match: { any_of: [{ prefix: ['app', 'create'] }] },
  expect: {},
};
const sameAs = (from: 'arguments' | 'output', from_path: string[]): ValueMatcherShape => ({
  kind: 'same-as',
  path: ['id'],
  requirement_id: 'create',
  from,
  from_path,
});

test('an equals matcher is known without consulting any call', () => {
  expect(
    resolveExpectedField({ kind: 'equals', path: ['id'], value: 7 }, [], observe([])),
  ).toStrictEqual({ status: 'known', value: 7, evidence: [] });
});

test('same-as reads the referenced call output and arguments', () => {
  const observations = observe([
    call('c1', ['app', 'create'], {
      arguments: { name: 'demo' },
      output: { id: 'abc', nested: { n: 1 } },
    }),
  ]);
  expect(resolveExpectedField(sameAs('output', ['id']), [create], observations)).toStrictEqual({
    status: 'known',
    value: 'abc',
    evidence: [{ path: 'calls/c1.json', pointer: '/' }],
  });
  expect(resolveExpectedField(sameAs('arguments', ['name']), [create], observations)).toStrictEqual(
    {
      status: 'known',
      value: 'demo',
      evidence: [{ path: 'calls/c1.json', pointer: '/' }],
    },
  );
});

test('same-as is unknown when the referenced call is missing or ambiguous', () => {
  const none = resolveExpectedField(sameAs('output', ['id']), [create], observe([]));
  expect(none).toStrictEqual({
    status: 'unknown',
    reason: 'Reference create needs one unambiguous call.',
    evidence: [],
  });
  const two = resolveExpectedField(
    sameAs('output', ['id']),
    [create],
    observe([call('c1', ['app', 'create']), call('c2', ['app', 'create'])]),
  );
  expect(two.status).toBe('unknown');
  expect(two.evidence).toStrictEqual([
    { path: 'calls/c1.json', pointer: '/' },
    { path: 'calls/c2.json', pointer: '/' },
  ]);
  expect(
    resolveExpectedField(sameAs('output', ['id']), [], observe([call('c1', ['app', 'create'])])),
  ).toStrictEqual({
    status: 'unknown',
    reason: 'Reference create needs one unambiguous call.',
    evidence: [],
  });
});

test('same-as from output needs complete, valid JSON output', () => {
  for (const over of [{ output_complete: false }, { json_valid: false }, { json_valid: null }]) {
    expect(
      resolveExpectedField(
        sameAs('output', ['id']),
        [create],
        observe([call('c1', ['app', 'create'], { output: { id: 'abc' }, ...over })]),
      ),
    ).toMatchObject({
      status: 'unknown',
      reason: 'Reference create needs complete JSON output.',
    });
  }
});

test('same-as is unknown when the referenced field is absent', () => {
  expect(
    resolveExpectedField(
      sameAs('output', ['missing']),
      [create],
      observe([call('c1', ['app', 'create'], { output: { id: 'abc' } })]),
    ),
  ).toMatchObject({
    status: 'unknown',
    reason: 'Reference create has no output field ["missing"].',
  });
});

test('selectCallObservation returns every match but exposes only a single call', () => {
  const one = selectCallObservation(create, observe([call('c1', ['app', 'create'])]));
  expect(one.calls).toHaveLength(1);
  expect(one.call?.id).toBe('c1');
  const two = selectCallObservation(
    create,
    observe([
      call('c1', ['app', 'create']),
      call('c2', ['app', 'create']),
      call('c3', ['app', 'x']),
    ]),
  );
  expect(two.calls.map((entry) => entry.id)).toStrictEqual(['c1', 'c2']);
  expect(two.call).toBeUndefined();
});

test('expect.output equals and same-as from output compare each field', () => {
  const show: CliRequirement = {
    id: 'show',
    kind: 'cli',
    match: { any_of: [{ prefix: ['app', 'show'] }] },
    expect: {
      output: [{ kind: 'equals', path: ['state'], value: 'READY' }, sameAs('output', ['id'])],
    },
  };
  const verdicts = (showOutput: CliObservation['output'], over: Partial<CliObservation> = {}) =>
    compareJsonFields(
      show,
      [create, show],
      observe([
        call('c1', ['app', 'create'], { output: { id: 'abc' } }),
        call('c2', ['app', 'show'], { output: showOutput, ...over }),
      ]),
    ).map((entry) => entry.verdict);
  expect(
    compareJsonFields(
      show,
      [create, show],
      observe([
        call('c1', ['app', 'create'], { output: { id: 'abc' } }),
        call('c2', ['app', 'show'], { output: { state: 'READY', id: 'zzz' } }),
      ]),
    ),
  ).toStrictEqual([
    {
      verdict: 'pass',
      explanation: 'JSON field ["state"] matches the configured expectation.',
      evidence: [{ path: 'calls/c2.json', pointer: '/' }],
    },
    {
      verdict: 'fail',
      explanation: 'JSON field ["id"] does not match the configured expectation.',
      evidence: [
        { path: 'calls/c2.json', pointer: '/' },
        { path: 'calls/c1.json', pointer: '/' },
      ],
    },
  ]);
  expect(verdicts({ state: 'READY', id: 'abc' })).toStrictEqual(['pass', 'pass']);
  expect(verdicts({ state: 'READY', id: 'zzz' })).toStrictEqual(['pass', 'fail']);
  expect(verdicts({ state: 'DOWN', id: 'abc' })).toStrictEqual(['fail', 'pass']);
  expect(verdicts({ state: 'READY' })).toStrictEqual(['pass', 'fail']);
  expect(verdicts({ state: 'READY', id: 'abc' }, { json_valid: false })).toStrictEqual([
    'fail',
    'fail',
  ]);
  expect(verdicts({ state: 'READY', id: 'abc' }, { output_complete: false })).toStrictEqual([
    'ungradable',
    'ungradable',
  ]);
});

test('same-as in expect.output compares call arguments and needs one referenced call', () => {
  const show: CliRequirement = {
    id: 'show',
    kind: 'cli',
    match: { any_of: [{ prefix: ['app', 'show'] }] },
    expect: { output: [sameAs('arguments', ['name'])] },
  };
  const verdicts = (created: CliObservation[], id: string) =>
    compareJsonFields(
      show,
      [create, show],
      observe([...created, call('c9', ['app', 'show'], { output: { id } })]),
    ).map((entry) => entry.verdict);
  const named = (id: string) => call(id, ['app', 'create'], { arguments: { name: 'demo' } });
  expect(verdicts([named('c1')], 'demo')).toStrictEqual(['pass']);
  expect(verdicts([named('c1')], 'other')).toStrictEqual(['fail']);
  expect(verdicts([named('c1'), named('c2')], 'demo')).toStrictEqual(['ungradable']);
});
