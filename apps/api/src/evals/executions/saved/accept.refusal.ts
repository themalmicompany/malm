import { ApiError, type ApiErrorCode } from '@malm/contracts';
import type { AdmissionAction } from './accept.types.ts';

export type RefusalKey =
  'input' | 'selection' | 'conflict' | 'stale' | 'held' | 'denied' | 'missing';

const savedCodes = {
  input: 'EXECUTION_ACTION_INPUT_INVALID',
  selection: 'EXECUTION_ACTION_SELECTION_INVALID',
  conflict: 'EXECUTION_REQUEST_CONFLICT',
  stale: 'EXECUTION_BASELINE_STALE',
  held: 'EXECUTION_ACTION_HELD',
  denied: 'EXECUTION_ORG_DENIED',
  missing: 'EXECUTION_NOT_FOUND',
} as const satisfies Record<RefusalKey, ApiErrorCode>;
const rerunCodes = {
  input: 'EXECUTION_RERUN_INPUT_INVALID',
  selection: 'EXECUTION_RERUN_SELECTION_INVALID',
  conflict: 'EXECUTION_RERUN_REQUEST_CONFLICT',
  stale: 'EXECUTION_RERUN_BASELINE_STALE',
  held: 'EXECUTION_RERUN_ACTION_HELD',
  denied: 'EXECUTION_RERUN_ORG_DENIED',
  missing: 'EXECUTION_RERUN_NOT_FOUND',
} as const satisfies Record<RefusalKey, ApiErrorCode>;

export const admissionCodes = (action: AdmissionAction) =>
  action === 'rerun' ? rerunCodes : savedCodes;

export const refusal = (codes: Record<RefusalKey, ApiErrorCode>, key: RefusalKey) =>
  new ApiError(
    key === 'missing' || key === 'denied' ? 404 : 409,
    codes[key],
    'The saved action was not admitted. Read the current acknowledged parent before retrying.',
  );
