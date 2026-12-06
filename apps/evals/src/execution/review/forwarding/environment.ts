import type { ReviewExecutionInput } from '../review-runtime.schema.ts';
import { modelRouteForAgent, type EvalAgent } from '@malm/eval-contracts';
import { forwardedReviewModelSchema, forwardedJudgeNonceSchema } from './model.schema.ts';

export const forwardedReviewerEnvironment = (reviewer: EvalAgent, base: string, nonce: string) => {
  modelRouteForAgent(reviewer);
  forwardedReviewModelSchema.parse({ base_url: base });
  forwardedJudgeNonceSchema.parse(nonce);
  const environment: Record<string, string> = { MALM_MODEL_BASE_URL: base };
  if (reviewer.kind === 'claude') {
    environment['ANTHROPIC_BASE_URL'] = base;
  } else if (reviewer.kind === 'codex') {
    environment['OPENAI_BASE_URL'] = `${base}/v1`;
  } else {
    environment['OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX'] = '4096';
  }
  return environment;
};

export const parseForwardedReviewer = (
  input: Pick<ReviewExecutionInput, 'forwardedModel' | 'reviewer' | 'credential'>,
) => {
  if (!input.forwardedModel) {
    return undefined;
  }
  if (!forwardedJudgeNonceSchema.safeParse(input.credential).success) {
    throw new Error('Forwarded review requires the assigned API-key nonce.');
  }
  modelRouteForAgent(input.reviewer);
  return forwardedReviewModelSchema.parse(input.forwardedModel);
};
