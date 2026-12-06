import type { EvalAgent } from '@malm/eval-contracts';
import { PhaseAdmissionQueue } from '../../execution/admission/phase-admission-queue.ts';

/** Native Harbor phases and isolated reviewers share the same concurrency admission. */
export const createPhaseAdmission = (concurrency: number, signal: AbortSignal) => {
  const queue = new PhaseAdmissionQueue(concurrency);
  return {
    admit: async (_reviewer: EvalAgent, requestSignal = signal) => ({
      release: await queue.acquire(requestSignal),
    }),
    stop: (error: Error) => {
      queue.stop(error);
    },
  };
};
