import { z } from 'zod';

export const waitingPhaseSchema = z.custom<{
  resolve: (release: () => Promise<void>) => void;
  reject: (error: Error) => void;
  detach: () => void;
}>();
export type WaitingPhase = z.infer<typeof waitingPhaseSchema>;
