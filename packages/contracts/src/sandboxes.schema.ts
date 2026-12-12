import { z } from 'zod';
import { secretNameSchema } from './secrets.schema.ts';

/** Malm's own Kubernetes sandbox: the default, and the only verified provider so far. */
export const kubernetesSandboxProvider = 'kubernetes';

/**
 * Harbor 0.22.0's sandbox environments plus Malm's `kubernetes`, sorted after the
 * default. Local environments (`docker`, `apple-container`, `singularity`) are left
 * out: a provider hosts only the sandbox, and a local Docker option is out of scope.
 * A stored provider this release no longer offers reads back as `kubernetes`.
 */
export const sandboxProviderNames = [
  'kubernetes',
  'ack',
  'beam',
  'blaxel',
  'cua-cloud',
  'cwsandbox',
  'daytona',
  'e2b',
  'ec2',
  'gke',
  'hf-sandbox',
  'hyperbrowser',
  'islo',
  'langsmith',
  'modal',
  'novita',
  'opensandbox',
  'openshift',
  'runloop',
  'skypilot',
  'tensorlake',
  'use-computer',
  'vercel',
  'wandb',
] as const;
export const sandboxProviderSchema = z.enum(sandboxProviderNames);
export type SandboxProvider = z.infer<typeof sandboxProviderSchema>;
/** A provider passes the shared sandbox test suite before it is marked verified. */
export const verifiedSandboxProviders: readonly SandboxProvider[] = [kubernetesSandboxProvider];
export const isSandboxProvider = (value: string): value is SandboxProvider =>
  sandboxProviderSchema.safeParse(value).success;

/** One selectable sandbox and whether the shared test suite has passed on it. */
export const sandboxProviderEntrySchema = z.strictObject({
  provider: sandboxProviderSchema,
  verified: z.boolean(),
});
export type SandboxProviderEntry = z.infer<typeof sandboxProviderEntrySchema>;

/** The organization's choice, with the name of the secret that holds a provider's API key. */
export const sandboxSelectionSchema = z.strictObject({
  provider: z.string().min(1),
  secret: secretNameSchema.nullable(),
});
export type SandboxSelection = z.infer<typeof sandboxSelectionSchema>;

/** Everything `malm sandboxes list` shows, and the result of choosing a sandbox. */
export const sandboxSettingsSchema = z.strictObject({
  selection: sandboxSelectionSchema,
  providers: z.array(sandboxProviderEntrySchema),
});
export type SandboxSettings = z.infer<typeof sandboxSettingsSchema>;

/**
 * Choose the organization's sandbox. `kubernetes` takes no secret; every other
 * provider needs the name of an active `sandbox` secret.
 */
export const sandboxSelectSchema = z.strictObject({
  provider: z.string().min(1).max(64),
  secret: secretNameSchema.optional(),
});
export type SandboxSelect = z.infer<typeof sandboxSelectSchema>;
