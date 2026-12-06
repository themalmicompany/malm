import { createHash } from 'node:crypto';
export { analystSettings as loadAnalystSettings } from '@malm/eval-contracts';

export const analysisHash = (value: string) => createHash('sha256').update(value).digest('hex');
