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
} as const satisfies Record<string, { status: number | readonly number[]; meaning: string }>;
