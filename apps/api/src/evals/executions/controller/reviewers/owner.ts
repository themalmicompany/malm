import type { z } from 'zod';
import type {
  controllerActionClaimSchema,
  controllerSavedReviewerSchema,
  checkpointReferenceSchema,
  trialPodIdentitySchema,
  kubernetesStopProofSchema,
  kubernetesReleaseProofSchema,
  kubernetesAbsenceProofSchema,
} from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Reviewer = z.infer<typeof controllerSavedReviewerSchema>;
export type ReviewerAllocation = {
  trial_id: string;
  attempt: number;
  context_id: string;
  state: string;
  reviewer: Reviewer | null;
};
/** Grading and advisory analysis retain separate ownership while sharing the pod lifecycle. */
export type ReviewerOwner = {
  pin: (scope: Scope, trial: string, value: Reviewer) => Promise<Reviewer>;
  requestPlacement: (scope: Scope, trial: string) => Promise<boolean>;
  recordPod: (
    scope: Scope,
    trial: string,
    identity: z.infer<typeof trialPodIdentitySchema>,
  ) => Promise<unknown>;
  stop: (
    scope: Scope,
    trial: string,
    proof: z.infer<typeof kubernetesStopProofSchema>,
  ) => Promise<unknown>;
  release: (
    scope: Scope,
    trial: string,
    proof:
      | z.infer<typeof kubernetesReleaseProofSchema>
      | Omit<z.infer<typeof kubernetesReleaseProofSchema>, 'acknowledgement_sha256'>
      | z.infer<typeof kubernetesAbsenceProofSchema>,
  ) => Promise<unknown>;
  uncertain: (scope: Scope, trial: string) => Promise<unknown>;
  read: (
    scope: Scope,
    trial: string,
  ) => Promise<
    | { reviewer: Reviewer | null; checkpoint: z.infer<typeof checkpointReferenceSchema> | null }
    | undefined
  >;
};
/** The release, owner and action every reviewer lifecycle step acts for. */
export type ReviewerCall = {
  config: ExecutionControllerConfig;
  owner: ReviewerOwner;
  scope: Scope;
};
