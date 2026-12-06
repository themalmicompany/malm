import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  chart,
  containers,
  findResource,
  helmAvailable,
  record,
  records,
  render,
} from './helm.fixture.ts';

describe.skipIf(!helmAvailable)('charts/malm: the controller registry configuration', () => {
  test('admits the private registry over HTTPS from controller egress', () => {
    const { docs } = render(join(chart, 'ci/controller.yaml'), [
      '--set',
      'controller.registry.endpoint=https://registry.example.test',
      '--set',
      'controller.registry.caSecret.name=registry-ca',
      '--set',
      'controller.registry.clientSecret.name=registry-client',
      '--set-json',
      'controller.networkPolicy.registryEndpoints=[{"cidr":"10.42.0.0/16","port":443}]',
    ]);
    const controllerEgress = records(
      record(findResource(docs, 'NetworkPolicy', 'malm-controller')?.spec)['egress'],
    );
    expect(controllerEgress).toContainEqual({
      to: [{ ipBlock: { cidr: '10.42.0.0/16' } }],
      ports: [{ protocol: 'TCP', port: 443 }],
    });
  });

  test('requires registry egress endpoints when the network policy and registry are both on', () => {
    expect(() =>
      render(join(chart, 'ci/controller.yaml'), [
        '--set',
        'controller.registry.endpoint=https://registry.example.test',
        '--set',
        'controller.registry.caSecret.name=registry-ca',
        '--set',
        'controller.registry.clientSecret.name=registry-client',
      ]),
    ).toThrow(/registryEndpoints/u);
  });

  /** Helm's own error text; the thrown message also echoes the --set arguments. */
  const renderFailure = (valuesFile: string, extraArgs: string[]): string => {
    try {
      render(valuesFile, extraArgs);
    } catch (error) {
      return error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
    }
    throw new Error('expected helm template to fail');
  };

  test('refuses partial and malformed registry configuration', () => {
    const values = join(chart, 'ci/controller.yaml');
    const settings = [
      'controller.registry.endpoint=https://registry.malm.internal:5000',
      'controller.registry.caSecret.name=malm-registry-ca',
      'controller.registry.clientSecret.name=malm-registry-push',
    ];
    for (let mask = 1; mask < 7; mask += 1) {
      const args = settings
        .filter((_, index) => mask & (1 << index))
        .flatMap((setting) => ['--set', setting]);
      expect(renderFailure(values, args), `mask ${String(mask)}`).toMatch(
        /controller\.registry needs endpoint, caSecret\.name and clientSecret\.name together/u,
      );
    }

    expect(renderFailure(values, ['--set', 'controller.admissionEnabled=true'])).toMatch(
      /controller\.admissionEnabled=true requires controller\.registry\.endpoint/u,
    );
    // A disabled controller ignores admissionEnabled, as before.
    expect(() =>
      render(join(chart, 'ci/bundled.yaml'), ['--set', 'controller.admissionEnabled=true']),
    ).not.toThrow();
    for (const endpoint of [
      'http://registry.malm.internal:5000',
      'https://registry.malm.internal:99999',
    ]) {
      expect(
        renderFailure(values, [
          '--set',
          `controller.registry.endpoint=${endpoint}`,
          '--set',
          'controller.registry.caSecret.name=malm-registry-ca',
          '--set',
          'controller.registry.clientSecret.name=malm-registry-push',
        ]),
        endpoint,
      ).toMatch(/'\/controller\/registry\/endpoint'.*does not match pattern/u);
    }
    expect(
      renderFailure(
        join(chart, 'ci/bundled.yaml'),
        settings.flatMap((setting) => ['--set', setting]),
      ),
    ).toMatch(/controller\.registry settings require controller\.enabled=true/u);
  });

  test('outside rehearsal, requires the registry and a compute image on its host', () => {
    const production = [
      '--set',
      'fullnameOverride=malm',
      '--set',
      'controller.rehearsal.enabled=false',
      '--set',
      'controller.trialApparmor=required',
      '--set',
      'controller.nodeProxyAccess.enabled=false',
      '--set',
      'controller.database.ca.existingSecret=malm-db-ca',
      '--set',
      'controller.model.ca.existingSecret=malm-model-ca',
      '--set-json',
      'controller.protectedAddresses=["10.0.0.1/32"]',
      '--set',
      'controller.model.baseUrl=https://10.68.0.10:8443',
      '--set',
      'trials.namespace=malm-trials',
      '--set',
      'external.postgresql.controllerUrl=postgresql://malm_controller:example@db.example.test:5432/malm?sslmode=verify-full&sslrootcert=/var/lib/malm-controller/postgres-ca.crt',
    ];
    const external = join(chart, 'ci/external.yaml');
    const withController = ['-f', join(chart, 'ci/controller.yaml'), ...production];
    const renderProduction = (extra: string[]) => render(external, [...withController, ...extra]);
    const failProduction = (extra: string[]) =>
      renderFailure(external, [...withController, ...extra]);
    const registry = (endpoint: string) => [
      '--set',
      `controller.registry.endpoint=${endpoint}`,
      '--set',
      'controller.registry.caSecret.name=malm-registry-ca',
      '--set',
      'controller.registry.clientSecret.name=malm-registry-push',
    ];
    const compute = (image: string) => ['--set', `controller.computeImage=${image}`];
    const digest = '0'.repeat(64);

    expect(failProduction([])).toMatch(
      /Outside rehearsal \(production or controller\.localInstall\), set controller\.registry\.endpoint, caSecret\.name and clientSecret\.name/u,
    );
    expect(failProduction(registry('https://Registry.Example.test:5000'))).toMatch(
      /controller\.computeImage must be registry\.example\.test:5000\/malm\/eval\/compute@sha256:<digest>/u,
    );
    expect(failProduction(registry('https://registry.example.test:443'))).toMatch(
      /must omit the default port :443/u,
    );
    const { docs } = renderProduction([
      ...registry('https://Registry.Example.test:5000/'),
      ...compute(`registry.example.test:5000/malm/eval/compute@sha256:${digest}`),
      '--set-json',
      'controller.networkPolicy.registryEndpoints=[{"cidr":"10.42.0.0/16","port":443}]',
    ]);
    expect(
      containers(docs)
        .flatMap((container) => container.env ?? [])
        .filter((entry) => entry.name === 'CONTROLLER_COMPUTE_IMAGE'),
    ).toStrictEqual([
      {
        name: 'CONTROLLER_COMPUTE_IMAGE',
        value: `registry.example.test:5000/malm/eval/compute@sha256:${digest}`,
      },
    ]);
  });
});
