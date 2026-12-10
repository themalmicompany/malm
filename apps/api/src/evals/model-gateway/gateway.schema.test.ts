import { expect, test } from 'vitest';
import { anthropicRequestSchema } from './gateway.schema.ts';
import { claudeCode210308Body } from './fixtures/claude-code-2.1.308-body.ts';

const message = {
  role: 'assistant' as const,
  content: 'Working.',
  output_config: { effort: 'high' as const },
};

test('requires only the routed model and a positive output limit', () => {
  const request = { model: 'claude-sonnet-5-5', max_tokens: 256000, messages: [message] };
  expect(anthropicRequestSchema.parse(request)).toStrictEqual({ ...request, stream: false });
  expect(() => anthropicRequestSchema.parse({ ...request, model: '' })).toThrow();
  expect(() => anthropicRequestSchema.parse({ ...request, max_tokens: 0 })).toThrow();
});

const claudeCodeRequest = {
  model: 'claude-sonnet-5-5',
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Read the failing test.' },
        { type: 'text', text: 'Explain why it fails.' },
      ],
    },
    {
      role: 'system',
      content: [{ type: 'text', text: 'Answer briefly.', cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'high' },
    },
  ],
  system: 'You are a coding assistant.',
  tools: [
    {
      name: 'read_file',
      description: 'Read a file from disk.',
      input_schema: { type: 'object' },
    },
  ],
  metadata: { user_id: 'claude-code' },
  max_tokens: 128000,
  thinking: { type: 'enabled', budget_tokens: 1024 },
  context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
  output_config: { effort: 'high' },
  stream: true,
};

test('accepts the real Claude Code request with a per-message system effort', () => {
  expect(anthropicRequestSchema.parse(claudeCodeRequest)).toStrictEqual(claudeCodeRequest);
});

test('accepts the Claude Code 2.1.308 follow-up turn with the tool_use caller', () => {
  expect(anthropicRequestSchema.parse(claudeCode210308Body)).toStrictEqual(claudeCode210308Body);
});
