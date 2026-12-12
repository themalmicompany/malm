import type { z } from 'zod';
import type {
  controllerActionClaimSchema,
  controllerSavedReviewerSchema,
  checkpointReferenceSchema,
  Sandbox,
  SandboxProof,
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
/**
 * How a reviewer's workspace ended: deleted after its output was acknowledged, deleted
 * without an acknowledgement (`null`), or proven never placed.
 */
export type ReviewerRelease =
  | { proof: SandboxProof; acknowledgementSha256: string | null }
  | { proof: SandboxProof; absent: true };
/** Grading and advisory analysis retain separate ownership while sharing the pod lifecycle. */
export type ReviewerOwner = {
  pin: (scope: Scope, trial: string, value: Reviewer) => Promise<Reviewer>;
  requestPlacement: (scope: Scope, trial: string) => Promise<boolean>;
  recordSandbox: (scope: Scope, trial: string, sandbox: Sandbox) => Promise<unknown>;
  stop: (scope: Scope, trial: string, proof: SandboxProof) => Promise<unknown>;
  release: (scope: Scope, trial: string, release: ReviewerRelease) => Promise<unknown>;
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
