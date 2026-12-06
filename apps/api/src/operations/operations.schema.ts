import { z } from 'zod';

export const readinessModeSchema = z.enum(['api', 'model-gateway']);
