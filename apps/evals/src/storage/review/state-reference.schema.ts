import { z } from 'zod';
import { inputPathSchema, sha256Schema } from '@malm/eval-contracts';
export const judgeStateReferenceSchema = z
  .object({ path: inputPathSchema, sha256: sha256Schema })
  .strict();
