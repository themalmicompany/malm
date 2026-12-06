import { expect, test } from 'vitest';
import { validReleaseTitle } from '../../.github/scripts/validate-release-title.ts';

test.each([
  ['feat(evals): queue execution', true],
  ['fix!: remove old execution path', true],
  ['docs: explain setup', true],
  ['', false],
  ['Add evals', false],
  ['feat(): title', false],
  ['feat: ', false],
  ['feat: valid\nmalicious command', false],
])('release title %j is accepted: %s', (title, accepted) => {
  expect(validReleaseTitle(title)).toBe(accepted);
});
