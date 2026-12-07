import { z } from 'zod';
import type { executionResourcesSchema } from '../../execution.schema.ts';

// Reserve host threads for concurrent Docker clients and interrupted evidence export.
export const processLimits = { cpu_millis: 500, memory_mib: 768, pids: 192 };
export const mainLimits = { cpu_millis: 500, memory_mib: 1024, pids: 64 };
export const taskPidLimit = (concurrency: number) =>
  processLimits.pids + mainLimits.pids * concurrency;

export const taskEnforcementSchema = z
  .object({
    protocol: z.literal('split_v1'),
    effective_concurrency: z.number().int().positive(),
    process: z
      .object({
        cpu_millis: z.literal(processLimits.cpu_millis),
        memory_mib: z.literal(processLimits.memory_mib),
        pids: z.literal(processLimits.pids),
      })
      .strict(),
    main: z
      .object({
        cpu_millis: z.literal(mainLimits.cpu_millis),
        memory_mib: z.literal(mainLimits.memory_mib),
        pids: z.literal(mainLimits.pids),
      })
      .strict(),
  })
  .strict();

export const createTaskEnforcement = (resources: z.infer<typeof executionResourcesSchema>) => {
  const concurrency = Math.min(
    resources.concurrency,
    Math.floor((resources.cpu_millis - processLimits.cpu_millis) / mainLimits.cpu_millis),
    Math.floor((resources.memory_mib - processLimits.memory_mib) / mainLimits.memory_mib),
    Math.floor((resources.pids - processLimits.pids) / mainLimits.pids),
  );
  if (concurrency < 1) {
    throw new Error('Accepted resources cannot support the bounded task profile.');
  }
  return taskEnforcementSchema.parse({
    protocol: 'split_v1',
    effective_concurrency: concurrency,
    process: processLimits,
    main: mainLimits,
  });
};

export const validateTaskEnforcement = (
  profile: z.infer<typeof taskEnforcementSchema>,
  resources: z.infer<typeof executionResourcesSchema>,
) => {
  const parsed = taskEnforcementSchema.parse(profile);
  if (parsed.effective_concurrency !== createTaskEnforcement(resources).effective_concurrency) {
    throw new Error('Task enforcement differs from the accepted resource allowance.');
  }
  return parsed;
};
