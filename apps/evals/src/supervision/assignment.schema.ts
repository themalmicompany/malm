import { z } from 'zod';
export {
  workerPreparationRequestSchema,
  workerTaskJournalSchema as launchJournalSchema,
} from '@malm/eval-contracts';

export const stdinChunkSchema = z.instanceof(Uint8Array);
