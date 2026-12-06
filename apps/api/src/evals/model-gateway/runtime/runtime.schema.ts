import { z } from 'zod';
import { modelConfigSchema } from '@malm/eval-contracts';
export const operatorModelConfigSchema = modelConfigSchema.strict();
export const operatorModelPathSchema = z
  .string()
  .regex(/^\/var\/lib\/malm-private\/model\/[A-Za-z0-9][A-Za-z0-9._-]*\.json$/u);
