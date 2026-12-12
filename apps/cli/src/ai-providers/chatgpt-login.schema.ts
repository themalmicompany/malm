import { z } from 'zod';

/** The fields of Codex's `auth.json` a ChatGPT login needs; the refresh token is never read. */
export const hostAuthSchema = z.looseObject({
  auth_mode: z.literal('chatgpt'),
  tokens: z.looseObject({ access_token: z.string().min(1), account_id: z.string().min(1) }),
});

export const accessClaimsSchema = z.looseObject({
  exp: z.number().int(),
  'https://api.openai.com/auth': z
    .looseObject({ chatgpt_plan_type: z.string().optional() })
    .optional(),
});

/** The ChatGPT backend's model list for the pinned Codex version. */
export const backendModelsSchema = z.looseObject({
  models: z.array(z.looseObject({ slug: z.string().min(1), visibility: z.string().optional() })),
});

/** The ChatGPT plan models saved in the local server's ConfigMap. */
export const savedPlanModelsSchema = z.array(z.string().min(1)).min(1);
