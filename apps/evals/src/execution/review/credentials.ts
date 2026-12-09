import type { EvalAgent } from '@malm/eval-contracts';

const providerKeys = new Map([
  ['openai', 'OPENAI_API_KEY'],
  ['anthropic', 'ANTHROPIC_API_KEY'],
  ['deepseek', 'DEEPSEEK_API_KEY'],
]);

/** A plan reviewer sends no key: the pod reads the plan token and the nonce travels only as the grant header. */
const planCredentials = (reviewer: EvalAgent, credential: string) => {
  if (reviewer.kind !== 'claude') {
    throw new Error('Only a Claude reviewer runs on the Claude plan.');
  }
  return { environment: {}, secrets: [credential] };
};

/** Select one explicit API key; never import a host login or credential cache. */
export const acquireReviewCredentials = (reviewer: EvalAgent, credential: string, plan = false) => {
  if (!credential.trim()) {
    throw new Error('The selected reviewer API key is unavailable.');
  }
  if (plan) {
    return planCredentials(reviewer, credential);
  }
  const provider =
    reviewer.kind === 'opencode'
      ? reviewer.model.split('/')[0]
      : reviewer.kind === 'codex'
        ? 'openai'
        : 'anthropic';
  const key = providerKeys.get(provider ?? '');
  if (!key) {
    throw new Error(
      'The OpenCode reviewer supports configured DeepSeek, OpenAI or Anthropic API credentials.',
    );
  }
  return { environment: { [key]: credential }, secrets: [credential] };
};
