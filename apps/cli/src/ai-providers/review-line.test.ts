import { expect, test } from 'vitest';
import { reviewsLine } from './review-line.ts';

const list = (configured: boolean) => ({
  providers: [
    {
      provider: 'anthropic' as const,
      state: configured ? ('configured' as const) : ('not_configured' as const),
      models: configured ? ['claude-sonnet-5-5'] : [],
    },
  ],
  review_models: [],
});

test('any agent credential enables reviews on each trial agent', () => {
  expect(reviewsLine(list(true))).toBe("on each trial's own agent and credential");
});

test('nothing connected leaves reviews off', () => {
  expect(reviewsLine(list(false))).toBe('off, they need an API key or a plan');
});
