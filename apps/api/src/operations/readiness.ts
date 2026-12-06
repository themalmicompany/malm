import { readFile } from 'node:fs/promises';
import { createHttpClient } from '@malm/http-client';
import type { z } from 'zod';
import { readinessModeSchema } from './operations.schema.ts';

export const checkReadiness = async (mode: z.infer<typeof readinessModeSchema>) => {
  const gateway = mode === 'model-gateway';
  const ca = gateway ? await readFile('/run/malm-control-ca.pem', 'utf8') : undefined;
  const response = await createHttpClient(
    gateway ? 'https://127.0.0.1:3110' : 'http://127.0.0.1:3101',
    ca,
  )('/health/ready', { timeoutMs: gateway ? 2000 : 4000 });
  response.body.destroy();
  return gateway ? response.status === 200 : response.status >= 200 && response.status < 300;
};

if (import.meta.main) {
  try {
    const mode = readinessModeSchema.parse(process.argv[2]);
    process.exitCode = (await checkReadiness(mode)) ? 0 : 1;
  } catch {
    process.exitCode = 1;
  }
}
