import { expect, test } from 'vitest';
import {
  activeAutomaticReviews,
  automaticReviewExclusions,
  automaticReviewKey,
} from './reviews.ts';

const execution = 'execution-a';
const sibling = 'execution-b';

test('one execution schedules each review under its own key', () => {
  expect(automaticReviewKey(execution, 'scenario-0-coding-agent-0-repeat-1')).toBe(
    'review:execution-a:scenario-0-coding-agent-0-repeat-1',
  );
  expect(automaticReviewKey(execution, 'scenario-0-coding-agent-0-repeat-2')).not.toBe(
    automaticReviewKey(execution, 'scenario-0-coding-agent-0-repeat-1'),
  );
});

test('review exclusion hides only that review while parents exclude the execution', () => {
  const keys = [
    'parent:' + execution,
    automaticReviewKey(sibling, 'scenario-0-coding-agent-0-repeat-1'),
    automaticReviewKey(execution, 'scenario-0-coding-agent-0-repeat-1'),
  ];
  expect(automaticReviewExclusions(keys)).toStrictEqual({
    executions: [execution],
    reviews: [
      'execution-b:scenario-0-coding-agent-0-repeat-1',
      'execution-a:scenario-0-coding-agent-0-repeat-1',
    ],
  });
});

test('active count reflects only automatic review keys', () => {
  expect(activeAutomaticReviews(['parent:' + execution])).toBe(0);
  expect(
    activeAutomaticReviews([
      'parent:' + execution,
      automaticReviewKey(execution, 'scenario-0-coding-agent-0-repeat-1'),
      automaticReviewKey(sibling, 'scenario-0-coding-agent-0-repeat-1'),
    ]),
  ).toBe(2);
});
