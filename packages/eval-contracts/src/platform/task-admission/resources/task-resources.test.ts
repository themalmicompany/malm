import { expect, test } from 'vitest';
import { createTaskEnforcement, taskPidLimit } from '@malm/eval-contracts';

test.each([1, 2] as const)(
  'the accepted PID budget supports %i concurrent trials',
  (concurrency) => {
    const profile = createTaskEnforcement({
      concurrency,
      cpu_millis: 1000 * concurrency,
      memory_mib: 3072,
      disk_mib: 8192,
      pids: taskPidLimit(concurrency),
      timeout_seconds: 240,
      model_calls: 32,
      model_tokens: 1048576,
    });
    expect(profile).toStrictEqual({
      protocol: 'split_v1',
      effective_concurrency: concurrency,
      process: { cpu_millis: 500, memory_mib: 768, pids: 192 },
      main: { cpu_millis: 500, memory_mib: 1024, pids: 64 },
    });
  },
);

test('recovery headroom is reserved in admission', () => {
  const resources = {
    concurrency: 1,
    cpu_millis: 1000,
    memory_mib: 3072,
    disk_mib: 8192,
    pids: taskPidLimit(1),
    timeout_seconds: 240,
    model_calls: 32,
    model_tokens: 1048576,
  };
  const profile = createTaskEnforcement(resources);
  expect(resources.pids).toBe(256);
  expect(() => createTaskEnforcement({ ...resources, pids: 160 })).toThrow(
    'Accepted resources cannot support the bounded task profile.',
  );
  expect(profile.process.pids).toBe(192);
});
