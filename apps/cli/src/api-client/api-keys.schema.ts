import { z } from 'zod';

/** A 204 no-content response: `DELETE /v1/orgs/:org/api-keys/:keyId` returns no body. */
export const apiKeyRevokeResponseSchema = z.undefined();
