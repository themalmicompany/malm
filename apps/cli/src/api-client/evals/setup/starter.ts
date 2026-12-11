// Offline starter for `malm eval setup --init`.
// It is a placeholder template, not a runnable evaluation: replace the company,
// MCP server, tool name and task with the user's own supported target.
import { evaluationSchemaUrl } from '@malm/eval-contracts';

const starterPromptLead = 'Replace this prompt';
const starterTool = 'your-tool';

/** Whether eval.json text still carries the placeholders the starters write. */
export const hasStarterPlaceholders = (text: string): boolean => {
  return text.includes(`"${starterPromptLead}`) || text.includes(`"${starterTool}"`);
};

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
      prompt: `${starterPromptLead} with one task your MCP server supports. Use only its documented tools, do not modify anything, and summarize the observable result.`,
      requirements: [
        { id: 'tool-call', kind: 'mcp', match: { tool: starterTool }, expect: { success: true } },
        { id: 'call-budget', kind: 'call-limit', max_calls: 3 },
      ],
    },
  ],
} as const;

/** Starter for an npm-installed CLI: `source` pins the package; the command defaults to its unscoped name. */
export const cliStarter = (
  source: { package: string; version: string },
  command = source.package.replace(/^@[^/]+\//u, ''),
) => {
  return {
    ...evaluationStarter,
    name: `${command} evaluation`,
    interface: { kind: 'cli' as const, command, readiness_args: ['--version'] },
    source: { kind: 'npm', ...source },
    scenarios: [
      {
        id: 'first-task',
        prompt: `${starterPromptLead} with one task ${command} supports. Use only its documented commands, do not modify anything, and summarize the observable result.`,
        requirements: [
          {
            id: 'cli-call',
            kind: 'cli',
            match: { any_of: [{ prefix: [command] }] },
            expect: { exit_code: 0 },
          },
          { id: 'call-budget', kind: 'call-limit', max_calls: 3 },
        ],
      },
    ],
  };
};

export const evaluationStarterJson = `${JSON.stringify(evaluationStarter, null, 2)}\n`;
