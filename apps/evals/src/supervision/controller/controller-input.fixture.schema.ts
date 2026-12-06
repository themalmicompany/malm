import { z } from 'zod';
import { envName } from '@malm/eval-contracts';

export const unorderedRecordSchema = z.record(envName, z.string());
