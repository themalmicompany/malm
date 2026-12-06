// Offline starter for `malm eval setup --init`.
// It is a placeholder template, not a runnable evaluation: replace the company,
// MCP server, tool name and task with the user's own supported target.
import { evaluationSchemaUrl } from '@malm/eval-contracts';

export const evaluationStarter = {
  $schema: evaluationSchemaUrl,
  name: 'Your MCP evaluation',
  company: {
    id: 'your-company',
    name: 'Your company',
    product: { id: 'your-product', name: 'Your product' },
  },
  interface: {
    kind: 'mcp-http',
    server_name: 'your-mcp-server',
    url: 'https://mcp.example.com/mcp',
  },
  agents: [
    {
      kind: 'claude',
      model: 'claude-sonnet-5-5',
      auth: { kind: 'api-key', key_env: 'ANTHROPIC_API_KEY' },
    },
  ],
  env: {
    ANTHROPIC_API_KEY: { kind: 'env', from_env: 'ANTHROPIC_API_KEY' },
  },
  settings: { concurrency: 1, repetitions: 1 },
  scenarios: [
    {
      id: 'first-task',
      prompt:
        'Replace this prompt with one task your MCP server supports. Use only its documented tools, do not modify anything, and summarize the observable result.',
      requirements: [
        { id: 'tool-call', kind: 'mcp', match: { tool: 'your-tool' }, expect: { success: true } },
        { id: 'call-budget', kind: 'call-limit', max_calls: 3 },
      ],
    },
  ],
} as const;

export const evaluationStarterJson = `${JSON.stringify(evaluationStarter, null, 2)}\n`;
