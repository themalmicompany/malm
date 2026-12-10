import { z } from 'zod';
import {
  controllerFailureCauseSchema,
  controllerScopeSchema,
  trialLaunchIntentSchema,
  trialPodIdentitySchema,
} from '@malm/eval-contracts';

/** What the user sees for an execution the new controller ended after an upgrade. */
export const controllerReleaseReplacedCause = controllerFailureCauseSchema.parse({
  code: 'CONTROLLER_RELEASE_REPLACED',
  message:
    'The server was upgraded while this execution ran, so the new controller stopped its work, deleted its pods and disks and ended it.',
  next: 'Run the evaluation again.',
});

/** The ownership fields of one live Kubernetes object. */
export const liveObjectSchema = z.object({
  metadata: z.object({
    uid: z.string(),
    labels: z.record(z.string(), z.string()).optional(),
  }),
});

/** An attempt the controller still holds, with what it recorded about its pod. */
export const heldAttemptRowSchema = controllerScopeSchema.extend({
  pod_identity: trialPodIdentitySchema.nullable(),
  launch_intent: trialLaunchIntentSchema.nullable(),
});

/** An unreleased attempt and the capture reservation it returns when it is released. */
export const releasedAttemptRowSchema = z.object({
  trial_id: z.string(),
  attempt: z.number().int(),
  controller_epoch: z.number().int(),
  bytes: z.coerce.number().int(),
  operations: z.coerce.number().int(),
});
