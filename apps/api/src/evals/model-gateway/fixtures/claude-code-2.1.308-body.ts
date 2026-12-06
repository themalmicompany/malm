// Captured from Claude Code 2.1.308 on a VM trial (main 1f9deb37), reduced to
// concrete values. The key names, roles and message order match the request
// the gateway rejected with `unrecognized_keys path ["messages",2,"content",0]
// keys ["caller"]`; only the captured string/number/boolean/object markers are
// replaced with literal values.
export const claudeCode210308Body = {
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
      content: 'Answer briefly.',
      output_config: { effort: 'high' },
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'toolu_01',
          name: 'read_file',
          input: { command: 'cat test.ts', description: 'Read the failing test.' },
          caller: { type: 'direct' },
        },
      ],
    },
    {
      role: 'user',
      content: [
        {
          tool_use_id: 'toolu_01',
          type: 'tool_result',
          content: 'Expected 1, received 2.',
          is_error: false,
        },
      ],
    },
    {
      role: 'system',
      content: [
        { type: 'text', text: 'Continue from the result.', cache_control: { type: 'ephemeral' } },
      ],
    },
  ],
  system: [
    { type: 'text', text: 'You are Claude Code.' },
    {
      type: 'text',
      text: 'Follow the repository instructions.',
      cache_control: { type: 'ephemeral' },
    },
    { type: 'text', text: 'Keep the diff small.', cache_control: { type: 'ephemeral' } },
  ],
  tools: [
    {
      name: 'read_file',
      description: 'Read a file.',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'edit_file',
      description: 'Edit a file.',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'run_test',
      description: 'Run a test.',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'search',
      description: 'Search the tree.',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'list_files',
      description: 'List files.',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'finish',
      description: 'Finish the turn.',
      input_schema: { type: 'object', properties: {} },
    },
  ],
  metadata: { user_id: 'claude-code' },
  max_tokens: 128000,
  thinking: { type: 'adaptive', display: 'updates' },
  context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
  output_config: { effort: 'high' },
  stream: true,
};
