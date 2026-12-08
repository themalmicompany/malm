/**
 * Better Auth field names are camelCase; the Drizzle tables use snake_case
 * properties like the rest of the repo. Every mapping below is required, and a
 * new column without one fails at the first query that touches it.
 */
export const userFields = {
  emailVerified: 'email_verified',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
} as const;
export const sessionFields = {
  expiresAt: 'expires_at',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  ipAddress: 'ip_address',
  userAgent: 'user_agent',
  userId: 'user_id',
} as const;
export const accountFields = {
  accountId: 'account_id',
  providerId: 'provider_id',
  userId: 'user_id',
  accessToken: 'access_token',
  refreshToken: 'refresh_token',
  idToken: 'id_token',
  accessTokenExpiresAt: 'access_token_expires_at',
  refreshTokenExpiresAt: 'refresh_token_expires_at',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
} as const;
export const verificationFields = {
  expiresAt: 'expires_at',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
} as const;
export const organizationFields = { createdAt: 'created_at' } as const;
export const memberFields = {
  organizationId: 'organization_id',
  userId: 'user_id',
  createdAt: 'created_at',
} as const;
export const invitationFields = {
  organizationId: 'organization_id',
  createdAt: 'created_at',
  expiresAt: 'expires_at',
  inviterId: 'inviter_id',
} as const;
export const deviceCodeFields = {
  deviceCode: 'device_code',
  userCode: 'user_code',
  userId: 'user_id',
  expiresAt: 'expires_at',
  status: 'status',
  lastPolledAt: 'last_polled_at',
  pollingInterval: 'polling_interval',
  clientId: 'client_id',
  scope: 'scope',
  organizationId: 'organization_id',
} as const;
