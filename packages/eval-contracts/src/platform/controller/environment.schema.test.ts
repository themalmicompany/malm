import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { kubernetesEnvironmentSchema } from './environment.schema.ts';

const image = `registry.example/malm@sha256:${'a'.repeat(64)}`;
const environment = {
  kubeconfig: '/var/run/malm/kubeconfig',
  namespace: 'malm-rehearsal',
  image,
  stdio_probe: { command: 'inventory-mcp', args: ['--stdio', '--label', 'two words'] },
};

test('a Kubernetes stdio probe is optional and strict', () => {
  expect(kubernetesEnvironmentSchema.parse(environment)).toStrictEqual({
    ...environment,
    apparmor: 'required',
  });
  const withoutProbe = {
    kubeconfig: environment.kubeconfig,
    namespace: environment.namespace,
    image: environment.image,
  };
  expect(kubernetesEnvironmentSchema.parse(withoutProbe)).toStrictEqual({
    ...withoutProbe,
    apparmor: 'required',
  });

  for (const stdio_probe of [
    { command: '', args: [] },
    { command: 'inventory-mcp' },
    { command: 'inventory-mcp', args: [1] },
    { command: 'inventory-mcp', args: [], extra: true },
  ]) {
    expect(kubernetesEnvironmentSchema.safeParse({ ...environment, stdio_probe }).success).toBe(
      false,
    );
  }
});

test('a reviewer cannot run a candidate stdio probe', () => {
  const reviewer = {
    ...environment,
    purpose: 'reviewer',
    resources: {
      cpu_millis: 2000,
      cpu_request_millis: 1000,
      memory_mib: 2048,
      pids: 64,
    },
  };
  expect(kubernetesEnvironmentSchema.safeParse(reviewer).success).toBe(false);
  expect(
    kubernetesEnvironmentSchema.safeParse({ ...reviewer, stdio_probe: undefined }).success,
  ).toBe(true);
});

test('a chart-managed model gateway carries its pod namespace and component for egress', async () => {
  const fixture = kubernetesEnvironmentSchema.parse(
    JSON.parse(
      await readFile(
        join(
          import.meta.dirname,
          '../../../../../apps/evals/src/execution/harbor/tests/fixtures/model-gateway-environment.json',
        ),
        'utf8',
      ),
    ),
  );
  expect(fixture).toStrictEqual({
    kubeconfig: '/var/run/malm/kubeconfig',
    namespace: 'malm-trials',
    image: `registry.example/malm@sha256:${'a'.repeat(64)}`,
    controller_managed: true,
    apparmor: 'required',
    model_gateway: {
      address: '10.43.0.10',
      port: 3110,
      namespace: 'malm',
      component: 'model-gateway',
    },
    model_ca:
      '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ2VydGlmaWNhdGVGaXh0dXJlMIIB\n-----END CERTIFICATE-----',
  });
  const gateway = fixture.model_gateway;
  expect.assert(gateway);
  for (const namespace of ['Malm', '-malm', 'malm-', 'malm_gateway', '']) {
    expect(
      kubernetesEnvironmentSchema.safeParse({
        ...fixture,
        model_gateway: { ...gateway, namespace },
      }).success,
    ).toBe(false);
  }
  expect(
    kubernetesEnvironmentSchema.safeParse({
      ...fixture,
      model_gateway: { ...gateway, extra: true },
    }).success,
  ).toBe(false);
  for (const modelGateway of [
    { ...gateway, component: undefined },
    { ...gateway, namespace: undefined },
    { ...gateway, component: 'model-gateway-api' },
  ]) {
    expect(
      kubernetesEnvironmentSchema.safeParse({ ...fixture, model_gateway: modelGateway }).success,
    ).toBe(false);
  }
});

test('egress peers carry optional lowercase DNS hostnames', () => {
  const withHost = [
    { address: '203.0.113.10', port: 443, hosts: ['learn.microsoft.com', 'learn.example.com'] },
  ];
  expect(kubernetesEnvironmentSchema.parse({ ...environment, egress: withHost })).toStrictEqual({
    ...environment,
    apparmor: 'required',
    egress: withHost,
  });
  const withoutHost = [{ address: '203.0.113.10', port: 443 }];
  expect(kubernetesEnvironmentSchema.parse({ ...environment, egress: withoutHost })).toStrictEqual({
    ...environment,
    apparmor: 'required',
    egress: withoutHost,
  });

  for (const host of [
    'Learn.microsoft.com',
    '-learn.microsoft.com',
    'learn-.microsoft.com',
    'localhost',
    '203.0.113.10',
    `${'a'.repeat(64)}.example.com`,
    `${'a'.repeat(250)}.com`,
  ]) {
    expect(
      kubernetesEnvironmentSchema.safeParse({
        ...environment,
        egress: [{ address: '203.0.113.10', port: 443, hosts: [host] }],
      }).success,
    ).toBe(false);
  }
  for (const hosts of [
    [],
    Array.from({ length: 9 }, (_, index) => `h${String(index)}.example.com`),
  ]) {
    expect(
      kubernetesEnvironmentSchema.safeParse({
        ...environment,
        egress: [{ address: '203.0.113.10', port: 443, hosts }],
      }).success,
    ).toBe(false);
  }
  expect(
    kubernetesEnvironmentSchema.safeParse({
      ...environment,
      egress: [{ address: '203.0.113.10', port: 443, extra: true }],
    }).success,
  ).toBe(false);
  expect(
    kubernetesEnvironmentSchema.safeParse({
      ...environment,
      egress: Array.from({ length: 33 }, () => ({ address: '203.0.113.10', port: 443 })),
    }).success,
  ).toBe(false);
});
