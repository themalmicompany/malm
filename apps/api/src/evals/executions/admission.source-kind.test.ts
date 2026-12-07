import { evalConfigSchema } from '@malm/eval-contracts';
import { expect, test } from 'vitest';
import { requireSupportedProfile } from './admission.ts';

const configWith = (source: unknown) =>
  evalConfigSchema.parse({
    name: 'Fixture evaluation',
    evaluation_id: 'source-kind-admission',
    company: {
      id: 'malm',
      name: 'Malm',
      logo_url: 'https://example.com/logo.svg',
      product: { id: 'fixture', name: 'Fixture' },
    },
    source,
    interface: { kind: 'cli', command: 'fixture' },
    env: { FIXTURE_KEY: { kind: 'env', from_env: 'FIXTURE_KEY' } },
    agents: [
      {
        kind: 'claude',
        model: 'claude-sonnet-5-5',
        auth: { kind: 'api-key', key_env: 'FIXTURE_KEY' },
      },
    ],
    settings: { repetitions: 1, concurrency: 1 },
    scenarios: [
      {
        id: 'scenario-0',
        prompt: 'Do the fixture task.',
        requirements: [
          {
            id: 'output',
            kind: 'cli',
            match: { any_of: [{ prefix: ['fixture', '--help'] }] },
            expect: { exit_code: 0 },
          },
        ],
      },
    ],
  });

test.each([
  { kind: 'go', module: 'example.com/cli', package: 'example.com/cli', version: 'v1.2.3' },
  { kind: 'cargo', package: 'fixture-cli', version: '1.2.3' },
])('admission refuses a stored $kind source with one stable code', (source) => {
  expect(() => {
    requireSupportedProfile(configWith(source));
  }).toThrow(
    expect.objectContaining({
      status: 400,
      code: 'EXECUTION_PROFILE_UNAVAILABLE',
      message:
        "Go and Cargo sources aren't supported on the local server yet; use npm, PyPI or an uploaded local executable.",
    }),
  );
});

test.each([
  { kind: 'npm', package: 'fixture-cli', version: '1.2.3' },
  { kind: 'local', path: 'fixture' },
])('admission still accepts a $kind source', (source) => {
  expect(() => {
    requireSupportedProfile(configWith(source));
  }).not.toThrow();
});
