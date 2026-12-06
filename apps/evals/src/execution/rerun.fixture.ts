import { evalConfigSchema, preparedEvalCandidateSchema } from '@malm/eval-contracts';

export const candidate = preparedEvalCandidateSchema.parse({
  kind: 'mcp-http',
  name: 'inventory',
  url: 'https://example.invalid/mcp',
  identity: { name: 'inventory' },
  inspection: { kind: 'mcp', tools: [] },
  runtime: {
    kind: 'docker',
    image: 'saved-image',
    image_id: `sha256:${'a'.repeat(64)}`,
    platform: 'linux/arm64',
    agent_installations: ['codex', 'claude'],
    working_directory: '/workspace',
  },
});
export const config = evalConfigSchema.parse({
  name: 'Inventory MCP',
  evaluation_id: 'test-selection',
  company: {
    id: 'inventory',
    name: 'Inventory, Inc.',
    logo_url: 'https://inventory.example/logo.svg',
    product: { id: 'inventory-mcp', name: 'Inventory MCP' },
  },
  interface: {
    kind: 'mcp-http',
    server_name: 'inventory',
    url: 'https://example.invalid/mcp',
  },
  agents: [
    { kind: 'codex', model: 'model-a', auth: { kind: 'api-key', key_env: 'FIRST_KEY' } },
    {
      kind: 'claude',
      model: 'model-b',
      auth: { kind: 'api-key', key_env: 'SECOND_KEY' },
    },
  ],
  env: {
    FIRST_KEY: { kind: 'env', from_env: 'FIRST_KEY' },
    SECOND_KEY: { kind: 'env', from_env: 'SECOND_KEY' },
  },
  settings: { repetitions: 3, concurrency: 2 },
  scenarios: Array.from({ length: 5 }, (_, index) => ({
    id: `scenario-${String(index)}`,
    prompt: 'List items.',
    requirements: [
      { id: 'output', kind: 'file', path: '/workspace/result', expect: { exists: true } },
    ],
  })),
});
