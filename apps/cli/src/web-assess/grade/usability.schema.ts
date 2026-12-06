import { z } from 'zod';

import type { ProbeResult, ResponseObservation } from './probing/http.ts';

export const usabilityInputSchema = z.custom<{
  initial: ResponseObservation;
  finalUrl: string;
  details: { title?: string; description?: string };
  declaredResults: Array<{ link: { relation: string; url: string }; result: ProbeResult }>;
  markdownNegotiation: ProbeResult;
  botMarkdown: ProbeResult;
}>();
