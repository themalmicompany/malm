import { z } from 'zod';
import type { SkillLifecycleStatus } from './installer/index.ts';

const destinationSchema = z.object({
  agents: z.array(z.string()),
  scope: z.string(),
  location: z.string(),
  skill_hashes: z.record(z.string(), z.string()).optional(),
});

export const lifecycleResultSchema = z.object({
  ready: z.boolean(),
  skills: z.object({
    status: z.custom<SkillLifecycleStatus>(),
    package_version: z.string(),
    destinations: z.array(destinationSchema),
  }),
});

export const packageIdentitySchema = z.looseObject({ name: z.string(), version: z.string() });
