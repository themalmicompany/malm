import type { AiProviderList } from './ai-providers.schema.ts';

/** Runs on the Claude plan are reviewed on the plan; other runs use the API key review models. */
export const reviewsLine = (list: AiProviderList): string => {
  const targets = list.providers.some(
    (item) => item.provider === 'claude-plan' && item.state === 'configured',
  )
    ? ['the Claude plan', ...list.review_models]
    : list.review_models;
  return targets.length
    ? `on ${targets.join(', ')}`
    : 'off, they need an API key or the Claude plan';
};
