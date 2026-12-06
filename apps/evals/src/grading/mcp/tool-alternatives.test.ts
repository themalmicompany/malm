import { expect, test } from 'vitest';
import { evalRequirementSchema } from '@malm/eval-contracts';
import { gradingObservationsSchema } from '../../evidence/observations.schema.ts';
import { checkToolResult } from './check-tool-result.ts';

test('equivalent MCP reads satisfy one route check without accepting unrelated tools', () => {
  const requirement = evalRequirementSchema.parse({
    id: 'interface-evidence',
    kind: 'mcp',
    match: { server: 'railway', tool: ['get-logs', 'list-deployments'] },
    expect: { success: true },
  });
  if (requirement.kind !== 'mcp') {
    throw new Error('Expected MCP requirement');
  }
  for (const tool of ['get-logs', 'list-deployments', 'list-variables']) {
    const evidence = [{ path: 'trajectory.json', pointer: '/steps/1' }];
    const call = {
      id: 'call',
      server: 'railway',
      tool,
      arguments: {},
      output: {},
      output_complete: true,
      json_valid: true,
      success: true,
      evidence,
    };
    const observations = gradingObservationsSchema.parse({
      shell: [],
      cli: [],
      mcp: [call],
      files: [],
      call_coverage: 'complete',
      call_count_evidence: evidence,
      limitations: [],
    });
    const result = checkToolResult(requirement, [requirement], observations);
    const matched = tool !== 'list-variables';
    expect(result).toStrictEqual({
      requirement_id: 'interface-evidence',
      verdict: matched ? 'pass' : 'fail',
      observation: {
        attempts: matched
          ? [
              {
                verdict: 'pass',
                observation: {
                  call_id: 'call',
                  server: 'railway',
                  tool,
                  arguments: {},
                  success: true,
                  output: {},
                },
                explanation: 'Expected tool success true; recorded true.',
              },
            ]
          : [],
        observed_calls: matched ? [] : [{ call_id: 'call', tool, arguments: {} }],
      },
      explanation: matched
        ? 'At least one of 1 matching calls satisfies every expectation. All attempts still count toward the call budget.'
        : 'No call in the complete retained evidence matched the required tool and arguments.',
      evidence,
    });
  }
});
