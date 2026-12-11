export const analysisConnectionErrorCodes = {
  AI_PROVIDER_MISSING: {
    status: 409,
    meaning: 'No AI provider credential is set for the models this evaluation needs.',
  },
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
  CONNECTION_USE_NOT_ALLOWED: {
    status: 409,
    meaning: 'eval.json references a connection whose use is not trial.',
  },
  CONNECTION_VERSION_UNAVAILABLE: {
    status: 409,
    meaning: 'The approved connection revision is unavailable.',
  },
} as const satisfies Record<string, { status: number | readonly number[]; meaning: string }>;
