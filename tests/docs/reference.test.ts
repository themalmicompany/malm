import { readFile } from 'node:fs/promises';
import { apiErrorCodes, objectStoreErrorCodeSchema } from '@malm/contracts';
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
