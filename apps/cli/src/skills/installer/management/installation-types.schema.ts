import { z } from 'zod';
import { installerErrorCodeSchema } from '../manifest.schema.ts';
import { agentTargetSchema, installScopeSchema } from '../targets.schema.ts';

export const destinationReceiptSchema = z.object({
  agents: z.array(z.string()),
  scope: z.string(),
  location: z.string(),
  status: z.enum(['installed', 'failed']),
  code: installerErrorCodeSchema.optional(),
});

export const installationReceiptSchema = z.object({
  package: z.string(),
  binary: z.string(),
  version: z.string(),
  skills: z.record(z.string(), z.string()),
  destinations: z.array(destinationReceiptSchema),
});

export const compatibilityLinkActionSchema = z.object({
  action: z.enum(['create', 'reuse', 'replace', 'remove']),
  name: z.string(),
  source: z.string(),
  target: z.string(),
});

export const compatibilityPlanSchema = z.object({
  agents: z.array(agentTargetSchema),
  scope: installScopeSchema,
  root: z.string(),
  location: z.string(),
  sourceRoot: z.string(),
  actions: z.array(compatibilityLinkActionSchema),
});
