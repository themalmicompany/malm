import { z } from 'zod';

import type { ProbeResult } from './probing/http.ts';

export const gradeProbeSchema = z.custom<{ url: string; result: ProbeResult }>();

export const discoverabilityInputSchema = z.custom<{
  finalUrl: string;
  robotsUrl: string;
  robots: ProbeResult;
  ard: z.infer<typeof gradeProbeSchema>;
  guide: z.infer<typeof gradeProbeSchema>;
  pricing: z.infer<typeof gradeProbeSchema>;
  auth: z.infer<typeof gradeProbeSchema>;
  openapi: z.infer<typeof gradeProbeSchema>;
  catalog: z.infer<typeof gradeProbeSchema>;
  mcp: z.infer<typeof gradeProbeSchema>;
  a2a: z.infer<typeof gradeProbeSchema>;
}>();
