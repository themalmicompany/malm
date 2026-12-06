import { z } from 'zod';
import type { TrialModelCredential } from '../execution/assigned/assignment.schema.ts';
import type { ReviewRuntime } from '../execution/review/review-runtime.schema.ts';
import type { executeReview } from '../execution/review/execute-review.ts';
import type { prepareReviewRuntime } from '../execution/review/runtime/prepare-runtime.ts';
import type { EvalAgent, ReviewAttempt } from '@malm/eval-contracts';

export const reviewRunOptionsSchema = z.custom<{
  environment?: NodeJS.ProcessEnv;
  modelCredentials?: TrialModelCredential[];
  signal?: AbortSignal;
  onAttempt?: (attempt: ReviewAttempt, path: string) => Promise<void>;
  onStarted?: (attempt: ReviewAttempt) => Promise<void>;
  onFatal?: (error: Error) => void;
  runtime?: ReviewRuntime;
  execute?: typeof executeReview;
  prepareRuntime?: typeof prepareReviewRuntime;
  admit?: (
    reviewer: EvalAgent,
    signal?: AbortSignal,
  ) => Promise<{
    release: () => Promise<void>;
  }>;
}>();
export type ReviewRunOptions = z.infer<typeof reviewRunOptionsSchema>;
