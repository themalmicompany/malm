export const analysisAttemptErrorCodes = {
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
    meaning: 'Attempt ownership or policy prevents secret delivery.',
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
} as const satisfies Record<string, { status: number | readonly number[]; meaning: string }>;
