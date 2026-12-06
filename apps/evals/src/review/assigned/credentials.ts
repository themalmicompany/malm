import type { AssignedReview } from './assignment.schema.ts';
import type { ReviewRunOptions } from '../review-run.schema.ts';
import {
  reviewModelBindingsSchema,
  forwardedJudgeNonceSchema,
} from '../../execution/review/forwarding/model.schema.ts';

/** Forwarded reviewer credentials are unique nonces for the exact assigned trial attempts. */
export const assignedReviewCredentials = (
  work: AssignedReview,
  options: ReviewRunOptions & { environment: NodeJS.ProcessEnv },
) => {
  if (!options.modelCredentials) {
    return undefined;
  }
  const bindings = reviewModelBindingsSchema.parse(options.modelCredentials);
  const names = new Set<string>(),
    values = new Set<string>(),
    pairs = new Set<string>();
  if (bindings.length !== work.trials.length) {
    throw new Error('Each assigned review trial requires one forwarding binding.');
  }
  for (const binding of bindings) {
    const nonce = options.environment[binding.credential_env];
    const pair = `${binding.trial_id}:${String(binding.attempt)}`;
    if (
      !work.trials.some(
        (trial) => trial.trial_id === binding.trial_id && trial.attempt === binding.attempt,
      ) ||
      !forwardedJudgeNonceSchema.safeParse(nonce).success ||
      !nonce ||
      names.has(binding.credential_env) ||
      values.has(nonce) ||
      pairs.has(pair)
    ) {
      throw new Error('Reviewer forwarding bindings must belong to distinct assigned attempts.');
    }
    names.add(binding.credential_env);
    values.add(nonce);
    pairs.add(pair);
  }
  return bindings;
};
