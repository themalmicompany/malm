import type { z } from 'zod';
import type {
  controllerReviewerCaptureSchema,
  KubernetesControlRequest,
  kubernetesAbsenceConfirmationSchema,
  kubernetesObservationSchema,
  kubernetesPodPlanSchema,
  kubernetesReleaseProofSchema,
  kubernetesStopProofSchema,
  trialPodIdentitySchema,
} from '@malm/eval-contracts';
import type {
  ExecutionControllerConfig,
  controllerNoStartCleanupSchema,
} from '../config.schema.ts';
import { kubernetesSandbox } from './kubernetes.ts';

// shortcut: identity, proofs and the request are still the Kubernetes types; #144 PR 2 makes them opaque.
type Intent = KubernetesControlRequest;
type Identity = z.infer<typeof trialPodIdentitySchema>;
type Observation = z.infer<typeof kubernetesObservationSchema>;

/**
 * What the controller needs from a trial or reviewer sandbox. `intent` is the saved launch
 * operation; each call names the sandbox by it and, once recorded, by its identity.
 */
export type SandboxAdapter = {
  /** Plan the sandbox for a new intent before anything is created. */
  plan: (
    config: ExecutionControllerConfig,
    intent: Intent,
  ) => Promise<z.infer<typeof kubernetesPodPlanSchema>>;
  /** Create the sandbox once; an uncertain create is observed, never repeated. */
  place: (config: ExecutionControllerConfig, intent: Intent) => Promise<Observation>;
  /** Find the sandbox by its recorded identity, or by the intent's name and labels. */
  observe: (
    config: ExecutionControllerConfig,
    intent: Intent,
    identity?: Identity,
  ) => Promise<Observation>;
  stop: (
    config: ExecutionControllerConfig,
    intent: Intent,
    identity: Identity,
  ) => Promise<z.infer<typeof kubernetesStopProofSchema>>;
  /** Delete the sandbox's workspace once its evidence is acknowledged. */
  release: (
    config: ExecutionControllerConfig,
    intent: Intent,
    acknowledged: { identity: Identity; acknowledgementSha256: string },
  ) => Promise<z.infer<typeof kubernetesReleaseProofSchema>>;
  /** Remove a sandbox whose task never started, with no acknowledgement. */
  removeUnstarted: (
    config: ExecutionControllerConfig,
    intent: Intent,
    identity: Identity,
  ) => Promise<z.infer<typeof controllerNoStartCleanupSchema>>;
  /** Prove that nothing from the intent exists. */
  confirmAbsent: (
    config: ExecutionControllerConfig,
    intent: Intent,
    identity: Identity | undefined,
  ) => Promise<z.infer<typeof kubernetesAbsenceConfirmationSchema>>;
  /** Read a stopped reviewer's output. */
  captureReviewer: (
    config: ExecutionControllerConfig,
    intent: Intent,
    identity: Identity | undefined,
  ) => Promise<z.infer<typeof controllerReviewerCaptureSchema>>;
};

/** The controller's sandbox provider. Kubernetes is the only one. */
export const sandbox: SandboxAdapter = kubernetesSandbox;
