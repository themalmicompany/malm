import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { EvalRunRecord } from '@malm/eval-contracts';
import { saveRunRecord } from '../execution-storage.ts';

const fingerprints = (secrets: string[]) =>
  secrets.map((secret) => createHash('sha256').update(secret).digest('hex'));

export const pinRedactionValues = async (
  directory: string,
  record: EvalRunRecord,
  secrets: string[],
) => {
  record.redaction_sha256 = [
    ...new Set([...(record.redaction_sha256 ?? []), ...fingerprints(secrets)]),
  ].sort();
  await saveRunRecord(join(directory, 'execution.json'), record);
};

export const redactionValuesAvailable = (record: EvalRunRecord, secrets: string[]) => {
  const available = new Set(fingerprints(secrets));
  return (
    record.redaction_sha256 !== undefined &&
    record.redaction_sha256.every((hash) => available.has(hash))
  );
};
