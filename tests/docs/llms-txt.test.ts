import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { renderLlmsTxt } from './llms-txt.ts';

test('docs/site/llms.txt matches the navigation and agent instructions', () => {
  // Regenerate with: node --experimental-strip-types tests/docs/llms-txt.ts --write
  expect(readFileSync('docs/site/llms.txt', 'utf8')).toStrictEqual(renderLlmsTxt());
});
