import { z } from 'zod';
import type { readTrialEvidence } from '../evidence/read-evidence.ts';

export const trialEvidenceSchema = z.custom<Awaited<ReturnType<typeof readTrialEvidence>>>();
export type TrialEvidence = z.infer<typeof trialEvidenceSchema>;
