import { readFile } from 'node:fs/promises';
import { apiErrorCodes, objectStoreErrorCodeSchema } from '@malm/contracts';
import { evaluationSchemaUrl } from '@malm/eval-contracts';
import { expect, test } from 'vitest';
import { cliErrorCodes } from '../../apps/cli/src/error-codes.ts';
import { renderReferencePages } from '../../apps/cli/tooling/generate-reference.ts';

test('generated reference docs are current', async () => {
  const pages = await renderReferencePages();
  for (const page of pages) {
    const committed = await readFile(page.path, 'utf8');
    expect(committed, 'Reference docs are stale. Run pnpm docs:reference.').toStrictEqual(
      page.contents,
    );
  }
  const evalJson = pages.find((page) => page.path.endsWith('/eval-json.mdx'));
  expect(evalJson?.contents).not.toContain('linear_mtest_update');
  expect(evalJson?.contents).not.toContain('linear-observation');
});

test('every committed eval schema copy is byte-identical and served by the docs site', async () => {
  const docs = await readFile('docs/site/schemas/eval/v1.json', 'utf8');
  const plugin = await readFile(
    'plugins/malm/skills/malm-eval-setup/references/eval-config.schema.json',
    'utf8',
  );
  expect(plugin).toStrictEqual(docs);
  // The docs site publishes docs/site/schemas/eval/v1.json at this path.
  expect(evaluationSchemaUrl).toBe('https://docs.malmhq.com/schemas/eval/v1.json');
  expect(JSON.parse(docs)).toMatchObject({ $id: evaluationSchemaUrl });
});

test('error code registries are sorted and well formed', () => {
  const pattern = /^[A-Z][A-Z0-9_]+$/;
  for (const registry of [apiErrorCodes, cliErrorCodes]) {
    const codes = Object.keys(registry);
    expect(codes).toStrictEqual([...codes].sort());
    expect(codes.filter((code) => !pattern.test(code))).toStrictEqual([]);
  }
});

test('API error codes use the registry nouns and no retired noun', () => {
  const retired =
    /^(?:APPROVAL|CHECKPOINT|CONNECTIONS|CONTROLLER|EVALUATIONS|EVAL|GRADING|JUDG(?:E|ING)|NO_|RERUN|SAVED|SECRET|SOURCE|UPLOAD|WORKER)_/u;
  expect(Object.keys(apiErrorCodes).filter((code) => retired.test(code))).toStrictEqual([]);
});

test('the API error registry declares the codes the error handler sends itself', () => {
  const handlerCodes = [
    'INVALID_REQUEST',
    'PAYLOAD_TOO_LARGE',
    'RATE_LIMITED',
    'UNSUPPORTED_MEDIA_TYPE',
    'SERVICE_UNAVAILABLE',
    ...objectStoreErrorCodeSchema.options.map((code) => code.toUpperCase()),
  ];
  expect(handlerCodes.filter((code) => !Object.hasOwn(apiErrorCodes, code))).toStrictEqual([]);
});
