import { createHmac, timingSafeEqual } from 'node:crypto';
import type { z } from 'zod';
import { modelGrantSchema } from './gateway.schema.ts';
import { ModelError } from './limits.ts';
export const modelGrantLifetimeSeconds = 300;
export const signModelGrant = (claims: z.infer<typeof modelGrantSchema>, signingKey: string) => {
  const payload = Buffer.from(JSON.stringify(modelGrantSchema.parse(claims))).toString('base64url');
  return `${payload}.${createHmac('sha256', signingKey).update(payload).digest('base64url')}`;
};
export const verifyModelGrant = (token: string, signingKey: string) => {
  try {
    if (token.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token)) {
      throw new Error();
    }
    const [payload = '', signature = ''] = token.split('.');
    const expected = createHmac('sha256', signingKey).update(payload).digest();
    const supplied = Buffer.from(signature, 'base64url');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new Error();
    }
    const claims = modelGrantSchema.parse(
      JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
    );
    const now = Math.floor(Date.now() / 1000);
    if (
      claims.exp <= now ||
      claims.iat > now + 5 ||
      claims.exp - claims.iat > modelGrantLifetimeSeconds ||
      claims.exp <= claims.iat
    ) {
      throw new Error();
    }
    return claims;
  } catch {
    throw new ModelError('MODEL_GRANT_INVALID');
  }
};
