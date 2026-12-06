import { z } from 'zod';

export const agentTargetSchema = z.enum(['codex', 'claude', 'opencode', 'cursor']);
export const installScopeSchema = z.enum(['project', 'global']);

export const compatibilityDestinationSchema = z.object({
  agents: z.array(agentTargetSchema),
  root: z.string(),
  location: z.string(),
});

export const skillDestinationSchema = z.object({
  agents: z.array(agentTargetSchema),
  scope: installScopeSchema,
  root: z.string(),
  location: z.string(),
  compatibility: z.array(compatibilityDestinationSchema).optional(),
});

export const discoveryCopySchema = z.object({
  agent: agentTargetSchema,
  scope: installScopeSchema,
  root: z.string(),
  location: z.string(),
  skill: z.string(),
  state: z.enum(['managed', 'managed_modified', 'outdated', 'unmanaged', 'different_owner']),
});

export const skillLifecycleStatusSchema = z.enum([
  'conflicting',
  'shadowed',
  'outdated',
  'missing',
  'installed',
  'partial',
]);
