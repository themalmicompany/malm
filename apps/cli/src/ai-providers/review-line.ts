import type { AiProviderList } from './ai-providers.schema.ts';

/** Each trial is reviewed by its own agent, model and plan or key. */
export const reviewsLine = (list: AiProviderList): string =>
  list.providers.some((item) => item.state === 'configured')
    ? "on each trial's own agent and credential"
    : 'off, they need an API key or a plan';
