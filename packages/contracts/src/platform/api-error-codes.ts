/**
 * Stable error codes the public API returns in an error body as `error.code`.
 *
 * Each code is declared once with the HTTP status or statuses the API pairs it
 * with and its user-facing meaning. `ApiError` accepts only these codes, the
 * public error handler's own codes are declared here too, and the error-code
 * reference is generated from this registry. Model gateway codes reach only
 * trial pods and live in `modelErrorCodeSchema`.
 */
export const apiErrorCodes = {
  ANALYSIS_ACTIVE: {
    status: 409,
    meaning: 'An analysis is already active or needs recovery for this execution.',
  },
  ANALYSIS_OUTPUT_INVALID: {
    status: 409,
    meaning: 'Analysis output no longer matches the source it was accepted from.',
  },
  ANALYSIS_OUTPUT_UNAVAILABLE: {
    status: 409,
    meaning: 'Analysis output has not been fully acknowledged and released.',
  },
  ANALYSIS_OWNER_LOST: {
    status: 409,
    meaning: 'The analysis owner lease expired before the review completed.',
  },
  ANALYSIS_QUEUE_FULL: {
    status: 409,
    meaning: 'The analysis queue or its source metadata allowance is full.',
  },
  ANALYSIS_READY_SOURCE_CANCELLED: {
    status: 409,
    meaning: 'The source execution is cancelling, so analysis cannot start yet.',
  },
  ANALYSIS_REQUEST_CONFLICT: {
    status: 409,
    meaning: 'The analysis request ID was already used with different inputs.',
  },
  ANALYSIS_REVIEWER_INVALID: {
    status: 400,
    meaning: 'The analysis reviewer is not an agent from the saved execution.',
  },
  ANALYSIS_SELECTION_INVALID: {
    status: 409,
    meaning: 'The selected analysis inventory is invalid or has no captured evidence.',
  },
  ANALYSIS_SELECTION_TOO_LARGE: {
    status: 409,
    meaning: 'The selected analysis inventory exceeds its allowance.',
  },
  ANALYSIS_SOURCE_STALE: {
    status: 409,
    meaning: 'The execution evidence changed after the analysis preview.',
  },
  ANALYSIS_SOURCE_UNAVAILABLE: {
    status: 409,
    meaning: 'Analysis requires a finalized, acknowledged controller report.',
  },
  ATTEMPT_COORDINATION_TIMEOUT: {
    status: 504,
    meaning: 'Kubernetes coordination timed out; the original launch intent is retained.',
  },
  ATTEMPT_LAUNCH_CONFLICT: {
    status: 409,
    meaning: 'The attempt already has a different launch intent.',
  },
  ATTEMPT_NOT_STARTABLE: {
    status: 409,
    meaning: 'Attempt ownership or policy prevents connection delivery.',
  },
  ATTEMPT_RUNTIME_CONFLICT: {
    status: 409,
    meaning: 'The observed runtime differs from the recorded attempt.',
  },
  ATTEMPT_START_UNCERTAIN: {
    status: 409,
    meaning: 'An uncertain attempt grant cannot be released as unstarted.',
  },
  ATTEMPT_STOP_UNCONFIRMED: {
    status: 409,
    meaning: 'Runtime stop proof is required before finalization.',
  },
  CLI_VERSION_UNSUPPORTED: {
    status: 426,
    meaning: 'The CLI is older than the minimum supported version.',
  },
  CONNECTION_AUTHORIZATION_FAILED: { status: 409, meaning: 'Connection authorization failed.' },
  CONNECTION_CHANGED: {
    status: 409,
    meaning: 'The pinned connection is missing, changed or inactive.',
  },
  CONNECTION_CONFLICT: {
    status: 409,
    meaning: 'The connection or operation already exists with different data.',
  },
  CONNECTION_CONSENT_EXPIRED: { status: 409, meaning: 'The connection consent session expired.' },
  CONNECTION_EXISTS: { status: 409, meaning: 'A connection with this name already exists.' },
  CONNECTION_FIELDS_INVALID: {
    status: 400,
    meaning: 'The supplied credential fields do not match the connection declaration.',
  },
  CONNECTION_FIELD_UNAVAILABLE: {
    status: 409,
    meaning: 'The pinned connection has no valid value for its field.',
  },
  CONNECTION_HISTORY_FULL: {
    status: 409,
    meaning: 'The credential version reached its retained-token allowance.',
  },
  CONNECTION_KEY_UNAVAILABLE: {
    status: 503,
    meaning: 'The Connection encryption key is unavailable.',
  },
  CONNECTION_LIMIT: { status: 429, meaning: 'The organization connection allowance is full.' },
  CONNECTION_NOT_FOUND: {
    status: 404,
    meaning: 'The connection does not exist in this organization.',
  },
  CONNECTION_NOT_READY: {
    status: 409,
    meaning: 'A required connection is missing, changed, disabled or unauthorized.',
  },
  CONNECTION_OAUTH_CALLBACK_UNAVAILABLE: {
    status: 503,
    meaning: 'The operator has not configured the OAuth callback.',
  },
  CONNECTION_OAUTH_DISCOVERY: { status: 409, meaning: 'Connection OAuth discovery failed.' },
  CONNECTION_POLICY_CONFLICT: { status: 409, meaning: 'The connection policy changed.' },
  CONNECTION_RECONNECT_REQUIRED: {
    status: 409,
    meaning: 'The connection needs a fresh authorization before use.',
  },
  CONNECTION_REFERENCE_UNAVAILABLE: {
    status: 409,
    meaning: 'A required reference is not a live connection.',
  },
  CONNECTION_REPLACE_REQUIRED: {
    status: 409,
    meaning: 'The connection already holds a grant and must be replaced explicitly.',
  },
  CONNECTION_REQUIRED: {
    status: 409,
    meaning: 'An observer connection must be selected and synchronized before execution.',
  },
  CONNECTION_REVISION_CONFLICT: {
    status: 409,
    meaning: 'The connection changed; read it again before retrying.',
  },
  CONNECTION_SCOPE_MISMATCH: {
    status: 400,
    meaning: 'The connection does not authorize the selected destination origin.',
  },
  CONNECTION_TOKEN_LIFETIME: {
    status: 409,
    meaning: 'The access token lifetime cannot cover the execution timeout.',
  },
  CONNECTION_TOKEN_UNSUPPORTED: {
    status: 409,
    meaning: 'The connection returned a token type or lifetime that Malm cannot use.',
  },
  CONNECTION_UNAVAILABLE: {
    status: 503,
    meaning: 'Customer connections are not configured on this API.',
  },
  CONNECTION_VERSION_UNAVAILABLE: {
    status: 409,
    meaning: 'The approved connection revision is unavailable.',
  },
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
  GRADE_HISTORY_UNAVAILABLE: { status: 409, meaning: 'The stored grade history is inconsistent.' },
  GRADE_SCOPE_INVALID: {
    status: 409,
    meaning: 'The saved result does not match the acknowledged grade revision.',
  },
  GRADE_TOO_LARGE: { status: 409, meaning: 'Saved result metadata exceeds its bound.' },
  INVALID_REQUEST: { status: 413, meaning: 'The request is invalid.' },
  INVALID_UNICODE_STRING: {
    status: 400,
    meaning: 'A string contains characters that cannot be safely serialized.',
  },
  MODEL_ACCESS_UNAVAILABLE: {
    status: 409,
    meaning: 'This server has no trial controller or model gateway, so it cannot run trials.',
  },
  MODEL_GRANT_INVALID: { status: 401, meaning: 'A limited model grant is required.' },
  MODEL_GRANT_RESTORE_UNCERTAIN: {
    status: 409,
    meaning: 'The model grant binding is missing and its allocation is retained.',
  },
  MODEL_NOT_ALLOWED: {
    status: 409,
    meaning: "An agent's model is not one this server's model gateway serves.",
  },
  NOT_FOUND: { status: 404, meaning: 'The resource was not found in this organization.' },
  OBJECT_CONFLICT: {
    status: 409,
    meaning: 'A stored object already exists with different contents.',
  },
  OBJECT_HASH_MISMATCH: {
    status: 409,
    meaning: 'An uploaded object does not match its declared SHA-256 hash.',
  },
  OBJECT_METADATA_CORRUPT: { status: 503, meaning: 'Stored object metadata could not be read.' },
  OBJECT_METADATA_TOO_LARGE: { status: 503, meaning: 'Stored object metadata exceeds its bound.' },
  OBJECT_NOT_FOUND: { status: 503, meaning: 'A stored object the request needs is missing.' },
  OBJECT_SIZE_MISMATCH: {
    status: 409,
    meaning: 'An uploaded object does not have its declared size.',
  },
  OBJECT_STORE_CANCELLED: { status: 503, meaning: 'The object storage operation was cancelled.' },
  OBJECT_STORE_TIMEOUT: { status: 503, meaning: 'Object storage did not respond in time.' },
  OBJECT_STORE_UNAVAILABLE: { status: 503, meaning: 'Object storage is temporarily unavailable.' },
  ORG_ADMIN_REQUIRED: { status: 403, meaning: 'An organization admin must perform this action.' },
  ORG_API_KEY_INVALID: { status: 401, meaning: 'The organization API key is invalid.' },
  ORG_AUTH_REQUIRED: {
    status: 401,
    meaning: 'An organization API key or signed-in session is required.',
  },
  ORG_CLI_TOKEN_INVALID: { status: 401, meaning: 'The CLI login token is invalid or expired.' },
  ORG_IDENTITY_UNAVAILABLE: { status: 503, meaning: 'Identity verification is unavailable.' },
  ORG_MEMBERSHIP_REQUIRED: {
    status: 403,
    meaning: 'The caller needs an active membership in the selected organization.',
  },
  ORG_NOT_ENROLLED: { status: [403, 404], meaning: 'The organization is not enrolled.' },
  ORG_NOT_SELECTED: {
    status: 403,
    meaning: 'The caller is not a member of an organization or has not selected one.',
  },
  ORG_OAUTH_TOKEN_INVALID: { status: 401, meaning: 'The OAuth token is invalid or expired.' },
  ORG_SUSPENDED: { status: 403, meaning: 'The organization is suspended.' },
  PAYLOAD_TOO_LARGE: { status: 413, meaning: 'The request body exceeds the size the API accepts.' },
  PUBLICATION_APPROVAL_CONFLICT: {
    status: 409,
    meaning: 'The publication request changed or was withdrawn.',
  },
  PUBLICATION_APPROVAL_MISMATCH: {
    status: 409,
    meaning: 'Approval must name the exact projection and file inventory.',
  },
  PUBLICATION_CONNECTIONS_UNAVAILABLE: {
    status: 409,
    meaning: 'Publication connection checks are unavailable.',
  },
  PUBLICATION_SLUG_IMMUTABLE: { status: 409, meaning: 'The existing share slug must be retained.' },
  PUBLICATION_SUPERSEDED: { status: 409, meaning: 'The publication was withdrawn or replaced.' },
  PUBLICATION_UNSAFE: {
    status: 409,
    meaning: 'Publication content must be reviewed and secret checked.',
  },
  RATE_LIMITED: {
    status: 429,
    meaning: 'Too many requests; wait for the Retry-After interval and retry.',
  },
  REVIEW_BASELINE_LIMIT: {
    status: 409,
    meaning: 'The saved checkpoint has insufficient headroom for this review action.',
  },
  REVIEW_GRANT_STALE: { status: 409, meaning: 'The review grant or allocation changed.' },
  REVIEW_RECOVERY_REQUIRED: {
    status: 409,
    meaning: 'Review output is uncertain and needs recovery.',
  },
  REVIEW_SOURCE_UNAVAILABLE: {
    status: 409,
    meaning: 'No verified stopped attempt evidence is available for review.',
  },
  SERVICE_UNAVAILABLE: {
    status: 503,
    meaning: 'The API or one of its dependencies is temporarily unavailable.',
  },
  TRIAL_CHECKPOINT_CONFLICT: {
    status: 409,
    meaning: 'The trial capture identity or transfer changed.',
  },
  TRIAL_CHECKPOINT_GRADE_INVALID: {
    status: 409,
    meaning: 'The retained grade does not match its frozen trial evidence.',
  },
  TRIAL_CHECKPOINT_INCOMPLETE: {
    status: 409,
    meaning: 'Required checkpoint metadata is missing or exceeds its bound.',
  },
  TRIAL_CHECKPOINT_SCOPE_INVALID: {
    status: 409,
    meaning: 'The checkpoint file is outside the selected work.',
  },
  TRIAL_CHECKPOINT_UNAVAILABLE: {
    status: 409,
    meaning: 'Parent results are not fully acknowledged yet.',
  },
  TRIAL_OUTPUT_RELEASE_UNSAFE: {
    status: 409,
    meaning: 'Output allowance stays held until the work is confirmed stopped and captured.',
  },
  TRIAL_PLAN_REVIEW_UNSUPPORTED: {
    status: 400,
    meaning:
      'Plan authentication cannot run AI-reviewed expectations or analysis when the server serves no review model. Add an Anthropic, OpenAI or DeepSeek provider key.',
  },
  TRIAL_PLAN_SECRET_INVALID: {
    status: 409,
    meaning: 'The Claude plan Secret does not carry the exact CLI labels and one oauth-token key.',
  },
  TRIAL_PLAN_SECRET_MISSING: {
    status: 409,
    meaning: 'The CLI did not create the Claude plan Secret before the trial started.',
  },
  TRIAL_PLAN_SECRET_READ_FAILED: {
    status: 409,
    meaning: 'The controller could not read the Claude plan Secret.',
  },
  TRIAL_PLAN_UNSUPPORTED: {
    status: 400,
    meaning:
      'Claude plan authentication needs a local Malm server started by malm server up and a Claude Code agent.',
  },
  TRIAL_RELEASE_CONFLICT: {
    status: 409,
    meaning: 'The released capture differs from its original evidence authority.',
  },
  TRIAL_SCOPE_STALE: { status: 409, meaning: 'This controller no longer owns the attempt scope.' },
  UNSUPPORTED_MEDIA_TYPE: {
    status: 415,
    meaning: 'The request body must use the supported media type.',
  },
  USAGE_RANGE_INVALID: {
    status: 400,
    meaning: 'The usage range must be a positive interval of at most 31 days.',
  },
} as const satisfies Record<string, { status: number | readonly number[]; meaning: string }>;

export type ApiErrorCode = keyof typeof apiErrorCodes;
