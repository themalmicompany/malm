import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, test } from 'vitest';
import { baselinePath, withoutDroppedTables } from './baseline.fixture.ts';

const run = promisify(execFile);
const apiRoot = fileURLToPath(new URL('../../apps/api/', import.meta.url));
const schemaEntry = fileURLToPath(
  new URL('../../apps/api/src/evals/database/tables/index.ts', import.meta.url),
);
const drizzleKit = fileURLToPath(
  new URL('../../apps/api/node_modules/.bin/drizzle-kit', import.meta.url),
);
const beginMarker = '-- BEGIN GENERATED (drizzle-kit 0000_baseline)\n';
const endMarker = '\n\n-- END GENERATED';

const generatedSection = (sqlText: string) => {
  const start = sqlText.indexOf(beginMarker);
  const end = sqlText.indexOf(endMarker);
  if (start < 0 || end < 0) {
    throw new Error('The baseline lost its generated-section markers.');
  }
  return sqlText.slice(start + beginMarker.length, end).trimEnd();
};

describe('the baseline is generated from the next/ schemas', () => {
  test('drizzle-kit check accepts the committed migrations', async () => {
    const { stdout, stderr } = await run(
      drizzleKit,
      ['check', '--config', 'drizzle.next.config.ts'],
      { cwd: apiRoot },
    );
    expect(`${stdout}${stderr}`).not.toMatch(/error|drift/iu);
  });

  test('regenerating the schema reproduces the committed SQL', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'malm-baseline-'));
    try {
      // A plain object default export keeps the temp config independent of the
      // repository's module resolution.
      const config = {
        dialect: 'postgresql',
        schema: [schemaEntry],
        out: join(directory, 'migrations'),
        schemaFilter: ['malm', 'auth', 'public'],
      };
      await writeFile(
        join(directory, 'drizzle.config.ts'),
        `export default ${JSON.stringify(config)};\n`,
      );
      await run(
        drizzleKit,
        ['generate', '--config', join(directory, 'drizzle.config.ts'), '--name', 'baseline'],
        { cwd: directory },
      );
      const regenerated = await readFile(join(directory, 'migrations/0000_baseline.sql'), 'utf8');
      const committed = await readFile(baselinePath, 'utf8');
      // Migration 0002 alters the controller policies to the missing-ok form of
      // the setting; apps/api policies.test.ts proves the snapshot matches it.
      // Migration 0005 adds execution_states.capacity_wait after the baseline; migration 0006
      // adds executions.review_agents and analyses.reviewer_agent. Migration 0007 lets the
      // controller read OAuth credentials and store a refreshed token. Migration 0010 adds
      // connections.use. Migration 0011 renames the connections table, constraints and policies
      // to secrets.
      const baselineForm = regenerated
        .replaceAll(/"secrets(_[a-z_]+)?"/gu, '"connections$1"')
        .replace("AND kind IN ('static', 'oauth2') AND status", "AND kind = 'static' AND status")
        .replace(/CREATE POLICY "connections_controller_refresh" [^\n]*\n/u, '')
        .replaceAll("current_setting('malm.org_id', true)", "current_setting('malm.org_id')")
        .replace('\t"capacity_wait" jsonb,\n', '')
        .replace('\t"review_agents" jsonb DEFAULT \'[]\'::jsonb NOT NULL,\n', '')
        .replace('\t"reviewer_agent" jsonb NOT NULL,\n', '')
        .replaceAll(/\t"uses_(chatgpt|claude)_plan" boolean DEFAULT false NOT NULL,\n/gu, '')
        .replace('\t"use" text NOT NULL,\n', '')
        .replace(
          `\tCONSTRAINT "connections_use_check" CHECK ("use" IN ('trial', 'model', 'sandbox')),\n`,
          '',
        );
      // Migration 0014 drops the execution-wide review flag and frozen reviewer list.
      const baselineWithoutDroppedColumns = withoutDroppedTables(generatedSection(committed))
        .replace('\t"uses_plan_auth" boolean DEFAULT false NOT NULL,\n', '')
        .replace('\t"review_agents" jsonb DEFAULT \'[]\'::jsonb NOT NULL,\n', '');
      expect(baselineForm.trimEnd()).toBe(baselineWithoutDroppedColumns);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
