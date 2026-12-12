export const platformErrorCodes = {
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
  PUBLICATION_SECRETS_UNAVAILABLE: {
    status: 409,
    meaning: 'Publication secret checks are unavailable.',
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
  SANDBOX_PROVIDER_UNKNOWN: {
    status: 400,
    meaning: 'Harbor does not offer this sandbox provider.',
  },
  SANDBOX_SECRET_DISABLED: {
    status: 409,
    meaning: 'The sandbox secret is disabled.',
  },
  SANDBOX_SECRET_REQUIRED: {
    status: 409,
    meaning: 'A provider sandbox needs the name of a sandbox secret.',
  },
  SANDBOX_SECRET_UNEXPECTED: {
    status: 400,
    meaning: 'Kubernetes takes no sandbox secret.',
  },
  SANDBOX_SECRET_USE_INVALID: {
    status: 409,
    meaning: 'The selected secret is not a sandbox secret.',
  },
  SECRET_AUTHORIZATION_FAILED: { status: 409, meaning: 'Secret authorization failed.' },
  SECRET_CHANGED: {
    status: 409,
    meaning: 'The pinned secret is missing, changed or inactive.',
  },
  SECRET_CONFLICT: {
    status: 409,
    meaning: 'The secret or operation already exists with different data.',
  },
  SECRET_CONSENT_EXPIRED: { status: 409, meaning: 'The secret consent session expired.' },
  SECRET_DESTINATION_INVALID: {
    status: 400,
    meaning: 'Only trial secrets have destination origins, and they need at least one.',
  },
  SECRET_EXISTS: { status: 409, meaning: 'A secret with this name already exists.' },
  SECRET_HISTORY_FULL: {
    status: 409,
    meaning: 'The credential version reached its retained-token allowance.',
  },
  SECRET_KEY_UNAVAILABLE: {
    status: 503,
    meaning: 'The Secret encryption key is unavailable.',
  },
  SECRET_LIMIT: { status: 429, meaning: 'The organization secret allowance is full.' },
  SECRET_NOT_FOUND: {
    status: 404,
    meaning: 'The secret does not exist in this organization.',
  },
  SECRET_NOT_READY: {
    status: 409,
    meaning: 'A required secret is missing, changed, disabled or unauthorized.',
  },
  SECRET_OAUTH_CALLBACK_UNAVAILABLE: {
    status: 503,
    meaning: 'The operator has not configured the OAuth callback.',
  },
  SECRET_OAUTH_DISCOVERY: { status: 409, meaning: 'Secret OAuth discovery failed.' },
  SECRET_POLICY_CONFLICT: { status: 409, meaning: 'The secret policy changed.' },
  SECRET_RECONNECT_REQUIRED: {
    status: 409,
    meaning: 'The secret needs a fresh authorization before use.',
  },
  SECRET_REFERENCE_UNAVAILABLE: {
    status: 409,
    meaning: 'A required reference is not a live secret.',
  },
  SECRET_REPLACE_REQUIRED: {
    status: 409,
    meaning: 'The secret already holds a grant and must be replaced explicitly.',
  },
  SECRET_REQUIRED: {
    status: 409,
    meaning: 'An observer secret must be selected and synchronized before execution.',
  },
  SECRET_REVISION_CONFLICT: {
    status: 409,
    meaning: 'The secret changed; read it again before retrying.',
  },
  SECRET_SCOPE_MISMATCH: {
    status: 400,
    meaning: 'The secret does not authorize the selected destination origin.',
  },
  SECRET_TOKEN_LIFETIME: {
    status: 409,
    meaning: 'The access token lifetime cannot cover the execution timeout.',
  },
  SECRET_TOKEN_UNSUPPORTED: {
    status: 409,
    meaning: 'The secret returned a token type or lifetime that Malm cannot use.',
  },
  SECRET_UNAVAILABLE: {
    status: 503,
    meaning: 'Customer secrets are not configured on this API.',
  },
  SECRET_USE_NOT_ALLOWED: {
    status: 409,
    meaning: 'eval.json references a secret whose use is not trial.',
  },
  SECRET_VALUE_INVALID: {
    status: 400,
    meaning: 'The secret value is missing, or was supplied for an OAuth secret that takes none.',
  },
  SECRET_VALUE_UNAVAILABLE: {
    status: 409,
    meaning: 'The pinned secret has no valid value.',
  },
  SECRET_VERSION_UNAVAILABLE: {
    status: 409,
    meaning: 'The approved secret revision is unavailable.',
  },
  SERVICE_UNAVAILABLE: {
    status: 503,
    meaning: 'The API or one of its dependencies is temporarily unavailable.',
  },
} as const satisfies Record<string, { status: number | readonly number[]; meaning: string }>;
