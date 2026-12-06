import { SkillInstallerError } from '../manifest.ts';
import type {
  compatibilityLinkActionSchema,
  compatibilityPlanSchema,
  destinationReceiptSchema,
  installationReceiptSchema,
} from './installation-types.schema.ts';
import type { z } from 'zod';

export type DestinationReceipt = z.infer<typeof destinationReceiptSchema>;

export type InstallationReceipt = z.infer<typeof installationReceiptSchema>;

export class PartialSkillInstallationError extends SkillInstallerError {
  constructor(readonly receipt: InstallationReceipt) {
    super(
      'SKILL_INSTALLATION_FAILED',
      'Skills were not installed in every selected location',
      'Fix the failed location and run setup again.',
    );
  }
}

export class CompatibilitySkillError extends SkillInstallerError {
  constructor(
    error: SkillInstallerError,
    readonly destination: { agents: string[]; scope: string; location: string },
  ) {
    super(error.code, error.message, error.hint);
  }
}

export type CompatibilityLinkAction = z.infer<typeof compatibilityLinkActionSchema>;

export type CompatibilityPlan = z.infer<typeof compatibilityPlanSchema>;
