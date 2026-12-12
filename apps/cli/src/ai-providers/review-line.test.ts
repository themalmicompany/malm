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

test('a plan-only server reviews on the plan', () => {
  expect(reviewsLine(list(true, []))).toBe('on the Claude plan');
});

test('a plan and an API key list both', () => {
  expect(reviewsLine(list(true, ['gpt-5']))).toBe('on the Claude plan, gpt-5');
});

test('API key only lists its models; nothing connected is off', () => {
  expect(reviewsLine(list(false, ['gpt-5']))).toBe('on gpt-5');
  expect(reviewsLine(list(false, []))).toBe('off, they need an API key or the Claude plan');
});
