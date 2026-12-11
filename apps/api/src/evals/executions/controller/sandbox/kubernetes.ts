import {
  controllerReviewerCaptureSchema,
  kubernetesAbsenceConfirmationSchema,
  kubernetesObservationSchema,
  kubernetesPodPlanSchema,
  kubernetesReleaseProofSchema,
  kubernetesStopProofSchema,
} from '@malm/eval-contracts';
import { controllerNoStartCleanupSchema } from '../config.schema.ts';
import { kubernetesControl } from '../control.ts';
import type { SandboxAdapter } from './adapter.ts';

/** Trial and reviewer pods through the sealed Kubernetes helper. */
export const kubernetesSandbox: SandboxAdapter = {
  plan: async (config, intent) =>
    kubernetesPodPlanSchema.parse(
      await kubernetesControl(config, { ...intent, operation: 'plan' }),
    ),
  place: async (config, intent) =>
    kubernetesObservationSchema.parse(
      await kubernetesControl(config, { ...intent, operation: 'place' }),
    ),
  observe: async (config, intent, identity) =>
    kubernetesObservationSchema.parse(
      await kubernetesControl(config, {
        ...intent,
        operation: 'observe',
        ...(identity ? { identity } : {}),
      }),
    ),
  stop: async (config, intent, identity) =>
    kubernetesStopProofSchema.parse(
      await kubernetesControl(config, { ...intent, operation: 'stop', identity }),
    ),
  release: async (config, intent, { identity, acknowledgementSha256 }) =>
    kubernetesReleaseProofSchema.parse(
      await kubernetesControl(config, {
        ...intent,
        operation: 'release',
        identity,
        acknowledgement_sha256: acknowledgementSha256,
      }),
    ),
  removeUnstarted: async (config, intent, identity) =>
    controllerNoStartCleanupSchema.parse(
      await kubernetesControl(config, { ...intent, operation: 'discard-unstarted', identity }),
    ),
  confirmAbsent: async (config, intent, identity) =>
    kubernetesAbsenceConfirmationSchema.parse(
      await kubernetesControl(config, { ...intent, operation: 'confirm-absent', identity }),
    ),
  captureReviewer: async (config, intent, identity) =>
    controllerReviewerCaptureSchema.parse(
      await kubernetesControl(config, { ...intent, operation: 'capture-reviewer', identity }),
    ),
};
