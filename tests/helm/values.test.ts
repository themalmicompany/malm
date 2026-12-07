import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { chart, child, children, helmAvailable, nameOf, render } from './helm.fixture.ts';

describe.skipIf(!helmAvailable)('charts/malm: chart values validation', () => {
  test('renders a fixed NodePort only for a NodePort API Service', () => {
    const bundled = join(chart, 'ci/bundled.yaml');
    const servicePorts = (extra: string[] = []) => {
      const { docs } = render(bundled, extra);
      const service = docs.find((doc) => doc.kind === 'Service' && nameOf(doc) === 'malm-api');
      return children(child(service, 'spec'), 'ports');
    };
    expect(servicePorts()).toStrictEqual([
      { name: 'public', port: 3100, targetPort: 'public', protocol: 'TCP' },
    ]);
    expect(
      servicePorts(['--set', 'api.service.type=NodePort', '--set', 'api.service.nodePort=31300']),
    ).toStrictEqual([
      {
        name: 'public',
        port: 3100,
        targetPort: 'public',
        protocol: 'TCP',
        nodePort: 31300,
      },
    ]);
    expect(() =>
      render(bundled, [
        '--set',
        'api.service.type=NodePort',
        '--set',
        'api.service.nodePort=29000',
      ]),
    ).toThrow(/nodePort/u);
  });

  test('tells the API its gateway models only when api.executionModels is a list', () => {
    const bundled = join(chart, 'ci/bundled.yaml');
    const declared = (extra: string[]) =>
      /EXECUTION_MODELS\n\s+value: (.*)/u.exec(render(bundled, extra).text)?.[1];
    expect(declared([])).toBeUndefined();
    expect(declared(['--set-json', 'api.executionModels=[]'])).toBe('""');
    expect(declared(['--set-json', 'api.executionModels=["a","b"]'])).toBe('"a,b"');
  });

  test('tells the API its provider-key models only when api.reviewModels is a list', () => {
    const bundled = join(chart, 'ci/bundled.yaml');
    const declared = (extra: string[]) =>
      /REVIEW_MODELS\n\s+value: (.*)/u.exec(render(bundled, extra).text)?.[1];
    expect(declared([])).toBeUndefined();
    expect(declared(['--set-json', 'api.reviewModels=[]'])).toBe('""');
    expect(declared(['--set-json', 'api.reviewModels=["a"]'])).toBe('"a"');
  });

  test('rejects values the chart cannot honour', () => {
    const bundled = join(chart, 'ci/bundled.yaml');
    expect(() =>
      render(bundled, ['--set', 'modelGateway.tls.certificateKey=server.crt']),
    ).toThrow();
    expect(() => render(bundled, ['--set', 'api.privatePort=3999'])).toThrow();
    expect(() => render(bundled, ['--set', 'organizationPolicy.enabled=true'])).toThrow();
  });

  test('rejects invalid values through the schema', () => {
    let failure: unknown;
    try {
      render(join(chart, 'ci/invalid.yaml'));
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    const stderr = failure instanceof Error && 'stderr' in failure ? String(failure.stderr) : '';
    const stdout = failure instanceof Error && 'stdout' in failure ? String(failure.stdout) : '';
    expect(`${stderr}${stdout}`).toMatch(/values.*schema|schema.*values/iu);
  });

  test('requires explicit preparation endpoints and a plain pinned image', () => {
    const values = join(chart, 'ci/preparation.yaml');
    const failure = (args: string[]): string => {
      try {
        render(values, args);
        return '';
      } catch (error) {
        const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
        const stdout = error instanceof Error && 'stdout' in error ? String(error.stdout) : '';
        return `${stderr}${stdout}`;
      }
    };

    // Enabling preparation pods without the API server or DNS endpoint lists
    // cannot reach the API server or resolve hosts. The template check runs
    // before the schema because the schema no longer duplicates these minimums.
    const messages = {
      apiServerEndpoints:
        'preparation.pods.enabled requires preparation.networkPolicy.apiServerEndpoints',
      dnsEndpoints: 'preparation.pods.enabled requires preparation.networkPolicy.dnsEndpoints',
    };
    for (const [key, message] of Object.entries(messages)) {
      expect(failure(['--set-json', `preparation.networkPolicy.${key}=[]`])).toContain(message);
    }
    expect(failure(['--set', 'preparation.builder.image='])).toContain(
      'preparation.pods.enabled requires preparation.builder.image',
    );

    // The image is pinned and unquoted in CEL: reject quotes and whitespace.
    const digest = 'a'.repeat(64);
    for (const repository of ['evil"quote', 'evil image']) {
      expect(
        failure([
          '--set-json',
          `preparation.builder.image=${JSON.stringify(`${repository}@sha256:${digest}`)}`,
        ]),
      ).toMatch(/preparation\/builder\/image.*does not match pattern/u);
    }
  });
});
