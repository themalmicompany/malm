import type { EvalAgent } from '@malm/eval-contracts';

/** Select one explicit API key; never import a host login or credential cache. */
export const acquireReviewCredentials = (reviewer: EvalAgent, credential: string) => {
  if (!credential.trim()) {
    throw new Error('The selected reviewer API key is unavailable.');
  }
  const provider =
    reviewer.kind === 'opencode'
      ? reviewer.model.split('/')[0]
      : reviewer.kind === 'codex'
        ? 'openai'
        : 'anthropic';
  const key =
    provider === 'openai'
      ? 'OPENAI_API_KEY'
      : provider === 'anthropic'
        ? 'ANTHROPIC_API_KEY'
        : provider === 'deepseek'
          ? 'DEEPSEEK_API_KEY'
          : null;
  if (!key) {
    throw new Error(
      'The OpenCode reviewer supports configured DeepSeek, OpenAI or Anthropic API credentials.',
    );
  }
  return { environment: { [key]: credential }, secrets: [credential] };
};
