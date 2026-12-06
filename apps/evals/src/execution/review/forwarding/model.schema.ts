import { isIPv4 } from 'node:net';
import { z } from 'zod';
import { trialModelCredentialSchema } from '../../assigned/assignment.schema.ts';

export const forwardedReviewModelSchema = z
  .object({
    base_url: trialModelCredentialSchema.shape.base_url.refine((value) => {
      const url = new URL(value);
      const octets = url.hostname.split('.').map(Number);
      return (
        ['http:', 'https:'].includes(url.protocol) &&
        value === url.origin &&
        Number(url.port) >= 1024 &&
        isIPv4(url.hostname) &&
        (octets[0] === 10 ||
          (octets[0] === 172 && (octets[1] ?? 0) >= 16 && (octets[1] ?? 32) <= 31) ||
          (octets[0] === 192 && octets[1] === 168))
      );
    }, 'A reviewer forwarder must use its private host gateway origin.'),
  })
  .strict();
export const forwardedJudgeNonceSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export const reviewModelBindingsSchema = z
  .array(
    trialModelCredentialSchema.extend({
      base_url: forwardedReviewModelSchema.shape.base_url,
    }),
  )
  .min(1)
  .max(64);
