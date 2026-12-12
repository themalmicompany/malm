import { expect, test } from 'vitest';
import { reviewsLine } from './review-line.ts';

const list = (plan: boolean, reviewModels: string[]) => ({
  providers: [
    {
      provider: 'claude-plan',
      state: plan ? ('configured' as const) : ('not_configured' as const),
      models: plan ? ['claude-sonnet-5-5'] : [],
    },
  ],
  review_models: reviewModels,
});

test('any agent credential enables reviews on each trial agent', () => {
  expect(reviewsLine(list(true, []))).toBe("on each trial's own agent and credential");
  expect(reviewsLine(list(false, ['gpt-5']))).toBe("on each trial's own agent and credential");
});

test('nothing connected leaves reviews off', () => {
  expect(reviewsLine(list(false, []))).toBe('off, they need an API key or a plan');
});
