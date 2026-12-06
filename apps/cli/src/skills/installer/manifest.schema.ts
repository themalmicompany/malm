import { z } from 'zod';

export const installerErrorCodeSchema = z.enum([
  'SKILL_CONFLICT',
  'SKILL_PATH_UNSAFE',
  'SKILL_INSTALLATION_BUSY',
  'SKILL_INSTALLATION_FAILED',
]);

export const managedManifestSchema = z
  .object({
    schema_version: z.literal('1.0.0'),
    package: z.string().min(1),
    binary: z.string().min(1),
    version: z.string().min(1),
    skills: z.record(z.string(), z.string().min(1)),
  })
  .strict();

export const bundledSuiteSchema = z.object({
  sourceRoot: z.string(),
  packageName: z.string(),
  previousPackageNames: z.array(z.string()).optional(),
  binary: z.string(),
  version: z.string(),
  skills: z.record(z.string(), z.string()),
});

export const installedSkillStateSchema = z.enum([
  'installed',
  'missing',
  'outdated',
  'managed_modified',
  'unmanaged',
]);

export const installedSkillInspectionSchema = z.object({
  name: z.string(),
  state: installedSkillStateSchema,
  expectedHash: z.string(),
  actualHash: z.string().optional(),
});
