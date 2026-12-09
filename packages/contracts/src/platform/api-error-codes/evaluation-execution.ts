export const evaluationExecutionErrorCodes = {
  EVALUATION_CONFIG_INVALID: {
    status: 400,
    meaning: 'The configuration does not match the selected evaluation.',
  },
  EVALUATION_INPUTS_INCOMPLETE: { status: 409, meaning: 'Inputs are incomplete, active or stale.' },
  EVALUATION_INPUTS_STALE: {
    status: 409,
    meaning: 'The evaluation inputs changed and must be resealed.',
  },
  EVALUATION_REVISION_CONFLICT: { status: 409, meaning: 'The evaluation or its evidence changed.' },
  EVALUATION_SOURCE_INPUT_MISSING: {
    status: 409,
    meaning: 'The declared executable must be uploaded and sealed before submission.',
  },
  EVALUATION_UPLOAD_ACTIVE: { status: 409, meaning: 'An earlier upload plan must finish first.' },
  EVALUATION_UPLOAD_CLOSED: { status: 409, meaning: 'The upload plan is closed or stale.' },
  EXECUTION_ACTION_HELD: { status: 409, meaning: 'Another owner holds this execution action.' },
  EXECUTION_ACTION_HISTORY_FULL: {
    status: 409,
    meaning: 'The execution action history allowance is full.',
  },
  EXECUTION_ACTION_INPUT_INVALID: {
    status: 409,
    meaning: 'The controller saved-action input is invalid.',
  },
  EXECUTION_ACTION_SELECTION_INVALID: {
    status: 409,
    meaning: 'The selected trials are not valid under this execution checkpoint.',
  },
  EXECUTION_ACTION_STALE: { status: 409, meaning: 'Execution action ownership changed.' },
  EXECUTION_BASELINE_STALE: {
    status: 409,
    meaning: 'The saved baseline changed before this controller action.',
  },
  EXECUTION_NOT_FOUND: {
    status: 404,
    meaning: 'The controller execution was not found in this organization.',
  },
  EXECUTION_ORG_DENIED: {
    status: 404,
    meaning: 'The organization may not perform this controller saved action.',
  },
  EXECUTION_OWNERSHIP_STALE: {
    status: 409,
    meaning: 'Fresh saved work requires its live owner and lease.',
  },
  EXECUTION_PREPARATION_CONFLICT: {
    status: 409,
    meaning: 'The frozen portable runtime differs from its accepted image.',
  },
  EXECUTION_PREPARATION_DENIED: {
    status: 409,
    meaning: 'Preparation cannot start under the current policy.',
  },
  EXECUTION_PREPARATION_STOP_UNCERTAIN: {
    status: 409,
    meaning: 'Preparation is preserved until its processes are confirmed stopped.',
  },
  EXECUTION_PROFILE_UNAVAILABLE: {
    status: 400,
    meaning: 'The selected execution profile does not support this configuration.',
  },
  EXECUTION_QUEUE_FULL: { status: 429, meaning: 'The execution action queue is full.' },
  EXECUTION_REPORT_CONFLICT: {
    status: 409,
    meaning: 'The original report action and its result pages must be preserved.',
  },
  EXECUTION_REQUEST_CONFLICT: {
    status: 409,
    meaning: 'The request ID was already used with different inputs.',
  },
  EXECUTION_REQUEST_HISTORY_UNAVAILABLE: {
    status: 409,
    meaning: 'Retained request evidence is unavailable.',
  },
  EXECUTION_REQUEST_RETIRED: {
    status: 409,
    meaning: 'The request is historical and must be read, not replayed.',
  },
  EXECUTION_RERUN_ACTION_HELD: { status: 409, meaning: 'Another owner holds the rerun action.' },
  EXECUTION_RERUN_BASELINE_STALE: {
    status: 409,
    meaning: 'The rerun baseline changed since it was read.',
  },
  EXECUTION_RERUN_HISTORY_FULL: { status: 409, meaning: 'The rerun history allowance is full.' },
  EXECUTION_RERUN_INPUT_INVALID: { status: 409, meaning: 'The rerun input is invalid.' },
  EXECUTION_RERUN_NOT_FOUND: {
    status: 404,
    meaning: 'The execution was not found in this organization.',
  },
  EXECUTION_RERUN_ORG_DENIED: {
    status: 404,
    meaning: 'The organization may not perform this saved rerun action.',
  },
  EXECUTION_RERUN_QUEUE_FULL: {
    status: 429,
    meaning: 'The rerun queue or source metadata allowance is full.',
  },
  EXECUTION_RERUN_REQUEST_CONFLICT: {
    status: 409,
    meaning: 'The saved rerun request ID was already used with different inputs.',
  },
  EXECUTION_RERUN_SELECTION_INVALID: {
    status: 409,
    meaning: 'The selected trials are not terminal attempts in the verified checkpoint.',
  },
  EXECUTION_RESULT_CURSOR_INVALID: {
    status: 400,
    meaning: 'The cursor does not belong to this parent result index.',
  },
  EXECUTION_SELECTION_INVALID: { status: 400, meaning: 'The trial selection is invalid.' },
} as const satisfies Record<string, { status: number | readonly number[]; meaning: string }>;
