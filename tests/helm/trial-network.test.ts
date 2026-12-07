import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { chart, findResource, helmAvailable, record, records, render } from './helm.fixture.ts';

const values = join(chart, 'ci/controller.yaml');
const publicPolicy = 'malm-trial-public-internet';

const trialPolicies = (extra: string[] = []) => {
  const { docs } = render(values, extra);
  return {
    deny: findResource(docs, 'NetworkPolicy', 'default-deny', 'malm-rehearsal'),
    open: findResource(docs, 'NetworkPolicy', publicPolicy, 'malm-rehearsal'),
  };
};

describe.skipIf(!helmAvailable)('charts/malm: trial pod internet access', () => {
  test('allows public 443 and 80 and excludes every private range and protected address', () => {
    const { open } = trialPolicies([
      '--set-json',
      'controller.protectedAddresses=["203.0.113.7","10.0.0.1/32"]',
    ]);
    // ci/controller.yaml also lists 240.0.0.0/4; the policy follows that list.
    const except = [
      '0.0.0.0/8',
      '10.0.0.0/8',
      '100.64.0.0/10',
      '127.0.0.0/8',
      '169.254.0.0/16',
      '172.16.0.0/12',
      '192.168.0.0/16',
      '198.18.0.0/15',
      '224.0.0.0/4',
      '240.0.0.0/4',
      '203.0.113.7/32',
      '10.0.0.1/32',
    ];
    expect(open?.spec).toStrictEqual({
      podSelector: { matchLabels: { 'malm.io/trial-network': 'public' } },
      policyTypes: ['Egress'],
      egress: [
        {
          to: [
            {
              ipBlock: {
                cidr: '0.0.0.0/0',
                except,
              },
            },
          ],
          ports: [
            { protocol: 'TCP', port: 443 },
            { protocol: 'TCP', port: 80 },
          ],
        },
      ],
    });
  });

  test('keeps the namespace default-deny and grants public access only to labelled pods', () => {
    const { deny, open } = trialPolicies();
    expect(record(deny?.spec)).toStrictEqual({
      podSelector: {},
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [],
    });
    // A sealed eval's pod carries no malm.io/trial-network label, so only the
    // per-trial DNS, gateway and MCP host rules apply to it.
    expect(record(record(open?.spec)['podSelector'])).toStrictEqual({
      matchLabels: { 'malm.io/trial-network': 'public' },
    });
    expect(records(record(open?.spec)['egress'])).toHaveLength(1);
  });
});
