import { z } from 'zod';

export const workspaceLayoutSchema = z.object({
  root: z.string(),
  metadata: z.string(),
  config: z.string(),
  evaluation: z.object({
    root: z.string(),
    work: z.string(),
    named: z.custom<(name: string) => string>(),
  }),
  skills: z.string(),
});
