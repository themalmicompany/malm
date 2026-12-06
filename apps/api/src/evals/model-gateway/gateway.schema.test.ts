import { expect, test } from 'vitest';
import {
  anthropicConversationMessageSchema,
  anthropicRequestSchema,
  anthropicSystemMessageSchema,
  toolUseSchema,
} from './gateway.schema.ts';
import { claudeCode210308Body } from './fixtures/claude-code-2.1.308-body.ts';

const message = {
  role: 'assistant' as const,
  content: 'Working.',
  output_config: { effort: 'high' as const },
};

test('accepts a per-message output effort', () => {
  expect(anthropicConversationMessageSchema.parse(message)).toStrictEqual(message);
});

test('rejects extra per-message output configuration fields', () => {
  expect(() =>
    anthropicConversationMessageSchema.parse({
      ...message,
      output_config: { effort: 'high', extra: 1 },
    }),
  ).toThrow();
});

test('accepts the 128k output maximum and rejects one token more', () => {
  const request = { model: 'claude-sonnet-5-5', max_tokens: 128000, messages: [message] };
  expect(anthropicRequestSchema.parse(request)).toStrictEqual({ ...request, stream: false });
  expect(() => anthropicRequestSchema.parse({ ...request, max_tokens: 128001 })).toThrow();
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

test('rejects extra mid-conversation system output configuration fields', () => {
  expect(() =>
    anthropicSystemMessageSchema.parse({
      role: 'system',
      content: 'Answer briefly.',
      output_config: { effort: 'high', extra: 1 },
    }),
  ).toThrow();
});

test('accepts a user message with output effort', () => {
  const userMessage = {
    role: 'user' as const,
    content: 'Explain the failure.',
    output_config: { effort: 'high' as const },
  };
  expect(anthropicConversationMessageSchema.parse(userMessage)).toStrictEqual(userMessage);
});

test('accepts a top-level output effort', () => {
  expect(anthropicRequestSchema.parse(claudeCodeRequest).output_config).toStrictEqual({
    effort: 'high',
  });
});

test('accepts the Claude Code 2.1.308 follow-up turn with the tool_use caller', () => {
  expect(anthropicRequestSchema.parse(claudeCode210308Body)).toStrictEqual(claudeCode210308Body);
});

const directToolUse = {
  type: 'tool_use' as const,
  id: 'toolu_01',
  name: 'read_file',
  input: {},
  caller: { type: 'direct' as const },
};

test('accepts a direct tool_use caller', () => {
  expect(toolUseSchema.parse(directToolUse)).toStrictEqual(directToolUse);
});

test('rejects extra tool_use caller fields', () => {
  expect(() =>
    toolUseSchema.parse({ ...directToolUse, caller: { type: 'direct', extra: 1 } }),
  ).toThrow();
});

test('rejects a non-direct tool_use caller', () => {
  expect(() =>
    toolUseSchema.parse({ ...directToolUse, caller: { type: 'code_execution' } }),
  ).toThrow();
});
