import { expect, test } from 'vitest';
import type { EvalRequirement } from '@malm/eval-contracts';
import {
  gradingObservationsSchema,
  type McpObservation,
} from '../../evidence/observations.schema.ts';
import { checkToolResult } from './check-tool-result.ts';
import { selectCallObservation } from '../shared/select-call-observation.ts';

const requirement: Extract<EvalRequirement, { kind: 'mcp' }> = {
  id: 'deployment',
  kind: 'mcp',
  match: {
    server: 'railway',
    tool: ['list-deployments', 'get-logs'],
    arguments: [{ kind: 'equals', path: ['service'], value: 'crm' }],
  },
  expect: { success: true },
};
const call = {
  id: 'call-1',
  server: 'railway',
  tool: 'get-logs',
  arguments: { service: 'crm' },
  success: true,
  output: {},
  output_complete: true,
  json_valid: true,
  evidence: [{ path: 'trace.json', pointer: '/calls/0' }],
};
const observations = (calls: McpObservation[], coverage = 'complete') =>
  gradingObservationsSchema.parse({
    shell: [],
    cli: [],
    mcp: calls,
    files: [],
    call_coverage: coverage,
    call_count_evidence: [{ path: 'trace.json', pointer: '/calls' }],
    limitations: [],
  });

test('either tool matches while server and arguments remain required', () => {
  for (const tool of ['list-deployments', 'get-logs']) {
    const matched = { ...call, tool };
    const retained = observations([
      { ...call, id: 'wrong-tool', tool: 'delete-service' },
      { ...call, id: 'wrong-server', server: 'other' },
      { ...call, id: 'wrong-arguments', arguments: { service: 'other' } },
      matched,
    ]);
    expect(selectCallObservation(requirement, retained)).toStrictEqual({
      calls: [matched],
      call: matched,
      evidence: [],
    });
    expect(checkToolResult(requirement, [requirement], retained).verdict).toStrictEqual('pass');
  }
});

test('tool alternatives still require success and preserve missing-evidence verdicts', () => {
  for (const success of [false, null]) {
    expect(
      checkToolResult(requirement, [requirement], observations([{ ...call, success }])).verdict,
    ).toStrictEqual(success === false ? 'fail' : 'ungradable');
  }
  expect(checkToolResult(requirement, [requirement], observations([])).verdict).toStrictEqual(
    'fail',
  );
  expect(
    checkToolResult(requirement, [requirement], observations([], 'partial')).verdict,
  ).toStrictEqual('ungradable');
  const retained = observations([call, { ...call, id: 'call-2', tool: 'list-deployments' }]);
  expect(selectCallObservation(requirement, retained)).toStrictEqual({
    calls: retained.mcp,
    call: undefined,
    evidence: [],
  });
});
