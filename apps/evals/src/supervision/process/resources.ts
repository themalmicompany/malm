import { readFile } from 'node:fs/promises';
import type { z } from 'zod';
import type {
  executionResourcesSchema,
  taskEnforcementSchema,
  scopedLaunchScopeSchema,
} from '@malm/eval-contracts';
import { assertScopeGeneration } from './scope-identity.ts';

export const scopeResourceProperties = (
  resources: z.infer<typeof executionResourcesSchema>,
  profile?: z.infer<typeof taskEnforcementSchema>,
) => {
  const limits = profile?.process ?? resources;
  return [
    `--property=MemoryMax=${String(limits.memory_mib * 1024 ** 2)}`,
    '--property=MemorySwapMax=0',
    `--property=TasksMax=${String(limits.pids)}`,
    `--property=CPUQuota=${String(limits.cpu_millis / 10)}%`,
    '--property=CPUQuotaPeriodSec=100ms',
    '--property=KillMode=control-group',
    '--property=TimeoutStopSec=15s',
  ];
};

export const verifyScopeResourceLimits = async (
  scope: z.infer<typeof scopedLaunchScopeSchema>,
  profile: z.infer<typeof taskEnforcementSchema>,
) => {
  await assertScopeGeneration(scope);
  const expected = {
    'memory.max': String(profile.process.memory_mib * 1024 ** 2),
    'memory.swap.max': '0',
    'pids.max': String(profile.process.pids),
    'cpu.max': `${String(profile.process.cpu_millis * 100)} 100000`,
  };
  for (const [name, value] of Object.entries(expected)) {
    if ((await readFile(`/sys/fs/cgroup${scope.cgroup}/${name}`, 'utf8')).trim() !== value) {
      throw new Error('Task process kernel limits differ from its sealed profile.');
    }
  }
  await assertScopeGeneration(scope);
};
