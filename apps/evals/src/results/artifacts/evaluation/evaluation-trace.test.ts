import { expect, test } from 'vitest';
import type { HarborTrajectory } from '../../../evidence/harbor/schemas/trajectory.schema.ts';
import { toEvaluationTraceArtifact } from './evaluation-trace.ts';

test('public trace pairs tool output and redacts recorded secrets', () => {
  const trajectory: HarborTrajectory = {
    schema_version: '1',
    session_id: 'private-session',
    steps: [
      {
        step_id: 1,
        timestamp: '2026-09-22T10:00:00.000Z',
        source: 'system',
        message: 'Use read-only tools.',
      },
      {
        step_id: 2,
        source: 'agent',
        message: 'I will inspect the project.',
        tool_calls: [
          {
            tool_call_id: 'call-1',
            function_name: 'exec_command',
            arguments: { command: 'inventory list', token: 'saved-secret' },
          },
        ],
      },
      {
        step_id: 3,
        source: 'tool',
        observation: {
          results: [{ source_call_id: 'call-1', content: 'saved-secret\nitem-a' }],
        },
      },
    ],
  };

  expect(
    toEvaluationTraceArtifact(trajectory, {
      generatedAt: '2026-09-22T10:03:00.000Z',
      evaluationId: 'inventory-evaluation',
      executionId: 'eval-test',
      trialId: 'scenario-0-coding-agent-0-repeat-1',
      scenarioId: 'list-items',
      secrets: ['saved-secret'],
      workingDirectory: '/workspace',
    }),
  ).toStrictEqual({
    schema_version: '0.2.0',
    generated_at: '2026-09-22T10:03:00.000Z',
    evaluation_id: 'inventory-evaluation',
    execution_id: 'eval-test',
    trial_id: 'scenario-0-coding-agent-0-repeat-1',
    attempt: 1,
    scenario_id: 'list-items',
    environment: { working_directory: '/workspace' },
    steps: [
      {
        step_id: 1,
        timestamp: '2026-09-22T10:00:00.000Z',
        source: 'system',
        message: { kind: 'markdown', value: 'Use read-only tools.', truncated: false },
        tool_calls: [],
        outputs: [],
      },
      {
        step_id: 2,
        source: 'agent',
        message: {
          kind: 'markdown',
          value: 'I will inspect the project.',
          truncated: false,
        },
        tool_calls: [
          {
            id: 'call-1',
            name: 'exec_command',
            label: 'inventory list',
            input: {
              kind: 'plain',
              value: '{\n  "command": "inventory list",\n  "token": "[REDACTED]"\n}',
              truncated: false,
            },
            outputs: [
              {
                content: {
                  kind: 'plain',
                  value: '[REDACTED]\nitem-a',
                  truncated: false,
                },
              },
            ],
          },
        ],
        outputs: [],
      },
      {
        step_id: 3,
        source: 'tool',
        message: null,
        tool_calls: [],
        outputs: [],
      },
    ],
    truncated: false,
  });
});

test('public trace preserves offset timestamps and missing IDs without pairing anonymous outputs', () => {
  const trajectory: HarborTrajectory = {
    schema_version: '1',
    session_id: 'missing-call-ids',
    steps: [
      {
        step_id: 1,
        timestamp: '2026-10-01T12:27:00+00:00',
        source: 'agent',
        tool_calls: [
          { tool_call_id: '', function_name: 'first_tool', arguments: {} },
          { tool_call_id: '', function_name: 'second_tool', arguments: {} },
        ],
      },
      {
        step_id: 2,
        source: 'tool',
        observation: {
          results: [{ source_call_id: '', content: 'Output with unknown call identity' }],
        },
      },
    ],
  };

  expect(
    toEvaluationTraceArtifact(trajectory, {
      generatedAt: '2026-10-01T12:47:00.000Z',
      evaluationId: 'railway-mcp',
      executionId: 'eval-test',
      trialId: 'trial-test',
      scenarioId: 'configuration',
    }),
  ).toStrictEqual({
    schema_version: '0.2.0',
    generated_at: '2026-10-01T12:47:00.000Z',
    evaluation_id: 'railway-mcp',
    execution_id: 'eval-test',
    trial_id: 'trial-test',
    attempt: 1,
    scenario_id: 'configuration',
    environment: null,
    steps: [
      {
        step_id: 1,
        timestamp: '2026-10-01T12:27:00+00:00',
        source: 'agent',
        message: null,
        tool_calls: ['first_tool', 'second_tool'].map((name) => ({
          id: null,
          name,
          label: name,
          input: { kind: 'plain', value: '{}', truncated: false },
          outputs: [],
        })),
        outputs: [],
      },
      {
        step_id: 2,
        source: 'tool',
        message: null,
        tool_calls: [],
        outputs: [
          {
            call_id: null,
            content: {
              kind: 'plain',
              value: 'Output with unknown call identity',
              truncated: false,
            },
          },
        ],
      },
    ],
    truncated: false,
  });
});

test('public trace labels use the first nonempty command line', () => {
  const artifact = toEvaluationTraceArtifact(
    {
      schema_version: '1',
      session_id: 'test',
      steps: [
        {
          step_id: 1,
          source: 'agent',
          tool_calls: [
            {
              tool_call_id: 'call-1',
              function_name: 'exec_command',
              arguments: { command: '\necho ready' },
            },
          ],
        },
      ],
    },
    {
      generatedAt: '2026-10-05T00:00:00.000Z',
      evaluationId: 'test',
      executionId: 'eval-test',
      trialId: 'scenario-0-coding-agent-0-repeat-1',
      scenarioId: 'test',
    },
  );
  expect(artifact.steps[0]?.tool_calls.map((call) => call.label)).toStrictEqual(['echo ready']);
});
