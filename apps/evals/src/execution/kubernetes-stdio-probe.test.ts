import { expect, test } from 'vitest';
import { kubernetesEnvironmentSchema } from '@malm/eval-contracts';

test('a reviewer Kubernetes environment never accepts a readiness probe', () => {
  const reviewer = {
    kubeconfig: '/var/run/malm/kubeconfig',
    namespace: 'malm-rehearsal',
    image: `registry.example/malm@sha256:${'a'.repeat(64)}`,
    purpose: 'reviewer' as const,
    resources: {
      cpu_millis: 2000,
      cpu_request_millis: 1000,
      memory_mib: 2048,
      pids: 64,
    },
    stdio_probe: { command: 'inventory-mcp', args: ['--stdio', '--label', 'two words'] },
  };
  expect(kubernetesEnvironmentSchema.safeParse(reviewer).success).toBe(false);
  expect(
    kubernetesEnvironmentSchema.safeParse({ ...reviewer, stdio_probe: undefined }).success,
  ).toBe(true);
});
