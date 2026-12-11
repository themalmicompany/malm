import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';

import { evalMcpForwarderComposeSchema } from '../proxies/forwarder-compose.schema.ts';
import type { nativeSecurityProfileSchema } from './schemas/harbor-evaluation-job.schema.ts';
import type { TaskProfile } from './job-config-input.ts';

const boundedMainService = (
  profile: TaskProfile,
  securityProfile: z.infer<typeof nativeSecurityProfileSchema>,
) => ({
  cpus: profile.main.cpu_millis / 1000,
  mem_limit: profile.main.memory_mib * 1024 ** 2,
  memswap_limit: profile.main.memory_mib * 1024 ** 2,
  pids_limit: profile.main.pids,
  restart: 'no',
  user: '1000:1000',
  privileged: false,
  read_only: true,
  cap_drop: ['ALL'],
  // Harbor's trusted root uploads/chown need these; task processes have no effective caps.
  cap_add: ['CHOWN', 'DAC_OVERRIDE'],
  security_opt: [
    'no-new-privileges:true',
    ...(securityProfile === 'apparmor-v1' ? ['apparmor=malm-trial-v1'] : []),
  ],
  pid: '',
  ipc: 'private',
  cgroup: 'private',
  entrypoint: [],
  logging: { driver: 'json-file', options: { 'max-size': '1m', 'max-file': '2' } },
});

/** One Docker task's compose file: the candidate image, its bounds and its env references. */
export const writeTaskCompose = async (task: {
  directory: string;
  image: string;
  executionId: string;
  profile: TaskProfile | undefined;
  securityProfile: z.infer<typeof nativeSecurityProfileSchema>;
  environment: Record<string, string>;
}) => {
  const compose = evalMcpForwarderComposeSchema.parse({
    services: {
      main: {
        image: task.image,
        labels: { 'com.malm.evaluation-run': task.executionId },
        ...(task.profile ? boundedMainService(task.profile, task.securityProfile) : {}),
        ...(Object.keys(task.environment).length ? { environment: task.environment } : {}),
      },
    },
  });
  await mkdir(join(task.directory, 'environment'), { recursive: true, mode: 0o700 });
  await writeFile(
    join(task.directory, 'environment', 'docker-compose.yaml'),
    `${JSON.stringify(compose, null, 2)}\n`,
    {
      mode: 0o600,
    },
  );
};
