import { readFile } from 'node:fs/promises';
import { supervisorIdentitySchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { errorCode } from '@malm/os-compat';

export const processIdentity = async () => {
  const stat = await readFile('/proc/self/stat', 'utf8');
  return supervisorIdentitySchema.parse({
    boot_id: (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
    pid: process.pid,
    start_ticks: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19],
  });
};
export const processStillRunning = async (identity: z.infer<typeof supervisorIdentitySchema>) => {
  if ((await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim() !== identity.boot_id) {
    return false;
  }
  try {
    const stat = await readFile(`/proc/${String(identity.pid)}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] === identity.start_ticks;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return false;
    }
    throw error;
  }
};
