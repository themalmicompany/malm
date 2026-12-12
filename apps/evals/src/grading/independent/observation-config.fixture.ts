import { mtestEvalConfigSchema } from '@malm/eval-contracts';

export const observationIssueId = '08b9022e-c2a9-4777-9673-02fd3179ca57';

/** The MTEST observation eval config; `declared` selects the Linear observation requirement. */
export const observationConfig = (declared: boolean) =>
  mtestEvalConfigSchema.parse({
    name: 'Observation fixture',
    evaluation_id: 'observation-fixture',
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
      {
        kind: 'codex',
        model: 'model-a',
        auth: { kind: 'api-key', key_env: 'FIRST_KEY' },
      },
    ],
    env: { FIRST_KEY: { kind: 'env', from_env: 'FIRST_KEY' } },
    settings: { repetitions: 1, concurrency: 1 },
    scenarios: [
      {
        id: 'scenario-0',
        prompt: 'Update the issue.',
        observation: {
          kind: 'linear_mtest_update',
          read_secret: {
            kind: 'secret',
            name: 'mtest-linear-read',
            field: 'read_token',
            id: '70000000-0000-4000-8000-000000000001',
            revision: 1,
          },
          allocations: [{ agent_index: 0, repetition: 1, issue_id: observationIssueId }],
        },
        requirements: declared
          ? [{ id: 'protected-fields', kind: 'linear-observation' as const }]
          : [{ id: 'budget', kind: 'call-limit' as const, max_calls: 3 }],
      },
    ],
  });
