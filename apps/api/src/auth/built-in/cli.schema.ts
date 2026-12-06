import { z } from 'zod';

/** The device approval body: one code and the one organization it is bound to. */
export const deviceDecisionBodySchema = z.object({ userCode: z.string().min(1).max(191) });
export const deviceApprovalBodySchema = deviceDecisionBodySchema.extend({
  organizationId: z.string().min(1).max(191),
});
/** The RFC 8628 exchange body. */
export const deviceTokenBodySchema = z.object({
  device_code: z.string().min(1).max(191),
  client_id: z.string().min(1).max(191),
});
/** A refresh token or logout body. */
export const refreshTokenBodySchema = z.object({ refresh_token: z.string().min(1).max(8192) });
