import type { ObjectStore } from '@malm/object-storage';
import type { ControllerScope } from '@malm/eval-contracts';
import type { Database } from '../../../database/connection.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import type { reportControllerError } from './diagnostics.ts';
import type { readControllerCounts } from './monitoring.ts';
import type { verifyControllerRuntime } from './release.ts';
import type { ParentReservation } from './runtime/capacity.ts';

/** State one controller process shares between its coordination loop, jobs and metrics. */
export type ControllerLoop = {
  config: ExecutionControllerConfig;
  pool: Database;
  store: ObjectStore;
  shutdown: AbortController;
  runtimeManifest: Awaited<ReturnType<typeof verifyControllerRuntime>>;
  retryAfter: Map<string, number>;
  /** Capture or recovery failures per attempt directory since the first; reset by a controller restart. */
  captureFailures: Map<string, { count: number; since: number }>;
  /** Failed attempts per automatic review; reset by a controller restart. */
  automaticReviewFailures: Map<string, number>;
  active: Map<string, Promise<void>>;
  control: Map<string, Promise<void>>;
  scopes: Map<string, { scope: ControllerScope; runtimeUnit: string | null | undefined }>;
  activeTrials: number;
  parentActions: Map<string, ParentReservation>;
  parentJobs: Map<string, Promise<void>>;
  parentRecoveryAfter: string | undefined;
  recoveryAfter: Pick<ControllerScope, 'execution_id' | 'trial_id' | 'attempt'> | undefined;
  /** Set once a pass finds no execution pinned to a release this image lacks. */
  replacedReleasesSettled: boolean;
  waitingForHeadroom: boolean;
  // The execution whose status currently says it waits for machine capacity.
  capacityWaitOn: { org_id: string; execution_id: string } | undefined;
  counts: Awaited<ReturnType<typeof readControllerCounts>>;
  analysisOldestWaitingSeconds: number;
  observedAt: number;
  countRetryAt: number;
  countsHealthy: boolean;
  countJob: Promise<void> | undefined;
  running: () => boolean;
  report: (
    error: unknown,
    scope?: Parameters<typeof reportControllerError>[2],
    trial?: string,
  ) => Promise<void>;
};
