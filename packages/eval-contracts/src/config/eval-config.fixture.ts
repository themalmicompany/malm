/** A minimal valid CLI eval config shared by the config tests. */
export const config = {
  name: 'Example CLI help',
  evaluation_id: 'example-cli',
  company: {
    id: 'example',
    name: 'Example, Inc.',
    logo_url: 'https://example.com/logo.svg',
    product: { id: 'example-cli', name: 'Example CLI' },
  },
  source: { kind: 'local' as const, path: 'example-cli' },
  interface: { kind: 'cli' as const, command: 'example' },
  env: { EXAMPLE_API_KEY: { kind: 'env' as const, from_env: 'EXAMPLE_API_KEY' } },
  agents: [
    {
      kind: 'codex' as const,
      model: 'gpt-5.5',
      auth: { kind: 'api-key', key_env: 'EXAMPLE_API_KEY' },
    },
  ],
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: [
    {
      id: 'help',
      prompt: 'Show the available commands.',
      requirements: [
        {
          id: 'help',
          kind: 'cli' as const,
          match: { any_of: [{ prefix: ['example', '--help'] }] },
          expect: { exit_code: 0 },
        },
      ],
    },
  ],
};
