import { readFile } from 'node:fs/promises';
import { expect } from 'vitest';
import { isJsonObject, parseJson } from '@malm/contracts';

export const id = '20000000-0000-4000-8000-000000000001';

/** Read a JSON fixture and assert it is an object so tests can spread it. */
export const objectFixture = async (path: string) => {
  const value = parseJson(await readFile(path, 'utf8'));
  expect.assert(isJsonObject(value));
  return value;
};

/** A valid committed lock entry, overridable per test. */
export const lockEntry = (overrides: Record<string, unknown> = {}) => ({
  origin: 'https://api.malmhq.com',
  organization_id: id,
  config: 'eval.json',
  evaluation_id: id,
  revision: 1,
  config_sha256: 'a'.repeat(64),
  input_reference: {
    key: 'sealed/inputs',
    bytes: 100,
    sha256: 'a'.repeat(64),
    revision: 1,
  },
  files: [],
  secrets: {},
  observations: {},
  ...overrides,
});

/** A definition the mocked API returns, already carrying the server-owned id. */
export const storedDefinition = (config: Record<string, unknown>, revision: number) => ({
  id,
  org_id: id,
  name: config['name'],
  config: { ...config, evaluation_id: id },
  revision: revision,
  created_by: { kind: 'api-key', id: 'fixture-key' },
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
});
