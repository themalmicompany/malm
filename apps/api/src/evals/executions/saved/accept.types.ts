import type { z } from 'zod';
import type { Actor } from '@malm/contracts';
import type {
  executionGradeRequestSchema,
  executionResourcesSchema,
  workRequestSchema,
} from '@malm/eval-contracts';
import type { savedAdmissionOutcomeSchema } from './saved.schema.ts';
import type { AdmissionWorkRow, LockedAdmissionTrial } from './admission.schema.ts';

export type SavedAction = 'grade' | 'render' | 'judge';
export type AdmissionAction = SavedAction | 'rerun';
export type AdmissionOutcome = z.infer<typeof savedAdmissionOutcomeSchema>['outcome'];
export type AdmissionRequest = z.infer<typeof executionGradeRequestSchema>;
export type AdmissionTrial = AdmissionRequest['trials'][number];
export type AdmissionDecisionRow = Pick<
  AdmissionWorkRow,
  | 'status'
  | 'selection'
  | 'is_materialized'
  | 'request'
  | 'organization_live'
  | 'action'
  | 'checkpoint'
  | 'result_head'
  | 'output_reserved'
  | 'live_attempt'
  | 'saved_actions_held'
  | 'automatic_actions'
> & {
  /** Presence is all the rerun guard reads; the stored shapes stay validated on read. */
  preparation: unknown;
  prepared_image: unknown;
};

export type AdmissionScope = { org: string; evaluation: string; execution: string };

export type SavedAllocation = {
  trial_id: string;
  attempt: number;
  grade_id: string;
  created_at: string;
  source_state?: { path: string; sha256: string };
};

/** What one accepted request carries between reading, planning and writing. */
export type AdmissionContext = {
  action: AdmissionAction;
  scope: AdmissionScope;
  body: AdmissionRequest;
  hash: string;
  actor: Actor;
  traceparent: string | undefined;
  requestedAt: string;
  baseline: { manifest_sha256: string; checkpoint: AdmissionWorkRow['checkpoint'] };
  row: AdmissionWorkRow;
  locked: LockedAdmissionTrial[];
};

export type AdmissionPlan = {
  work: z.infer<typeof workRequestSchema>;
  resources: z.infer<typeof executionResourcesSchema>;
  kind: 'grade' | 'review' | 'render' | 'rerun';
  savedAllocations: SavedAllocation[];
};
