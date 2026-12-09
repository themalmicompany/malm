import { beforeEach, expect, test, vi } from 'vitest';

const host = vi.hoisted(() => ({
  lookup: vi.fn<(name: string) => Promise<{ address: string; family: number }[]>>(),
}));

vi.mock('node:dns/promises', () => ({ lookup: host.lookup }));

import { resolveTargetEgress } from './target-egress.ts';

const resolve = (answers: Record<string, string[]>) => {
  host.lookup.mockImplementation((name) =>
    Promise.resolve((answers[name] ?? []).map((address) => ({ address, family: 4 }))),
  );
};

beforeEach(() => {
  vi.resetAllMocks();
});

test('each resolved peer records its hostname and default HTTPS port', async () => {
  resolve({ 'learn.microsoft.com': ['203.0.113.10'] });
  expect(await resolveTargetEgress(['https://learn.microsoft.com'])).toStrictEqual([
    { address: '203.0.113.10', port: 443, hosts: ['learn.microsoft.com'] },
  ]);
  expect(host.lookup).toHaveBeenCalledWith('learn.microsoft.com', { family: 4, all: true });
});

test('an explicit port and repeated origins keep one stable entry', async () => {
  resolve({ 'api.linear.app': ['198.51.100.20'] });
  expect(
    await resolveTargetEgress(['https://api.linear.app:8443', 'https://api.linear.app:8443']),
  ).toStrictEqual([{ address: '198.51.100.20', port: 8443, hosts: ['api.linear.app'] }]);
});

test('hosts sharing an address and port keep one entry listing both hosts', async () => {
  resolve({
    'b.example.com': ['203.0.113.7'],
    'a.example.com': ['203.0.113.7', '203.0.113.9'],
  });
  expect(
    await resolveTargetEgress([
      'https://b.example.com',
      'https://a.example.com',
      'https://a.example.com:80',
    ]),
  ).toStrictEqual([
    { address: '203.0.113.7', port: 80, hosts: ['a.example.com'] },
    { address: '203.0.113.7', port: 443, hosts: ['a.example.com', 'b.example.com'] },
    { address: '203.0.113.9', port: 80, hosts: ['a.example.com'] },
    { address: '203.0.113.9', port: 443, hosts: ['a.example.com'] },
  ]);
});

test('three hosts behind one 16-address CDN stay within the 16 entries the addresses need', async () => {
  const edge = Array.from({ length: 16 }, (_, index) => `203.0.113.${String(index + 1)}`);
  resolve({ 'a.example.com': edge, 'b.example.com': edge, 'c.example.com': edge });
  const egress = await resolveTargetEgress([
    'https://a.example.com',
    'https://b.example.com',
    'https://c.example.com',
  ]);
  expect(egress).toHaveLength(16);
  expect(egress[0]).toStrictEqual({
    address: '203.0.113.1',
    port: 443,
    hosts: ['a.example.com', 'b.example.com', 'c.example.com'],
  });
});

test('a name the pod cannot pin keeps its egress rule without a pin', async () => {
  resolve({ 'svc_a.example.com': ['203.0.113.12'] });
  expect(await resolveTargetEgress(['https://svc_a.example.com'])).toStrictEqual([
    { address: '203.0.113.12', port: 443 },
  ]);
});

test('an IP-literal origin needs no hostname pin', async () => {
  resolve({ '203.0.113.11': ['203.0.113.11'] });
  expect(await resolveTargetEgress(['https://203.0.113.11:8080'])).toStrictEqual([
    { address: '203.0.113.11', port: 8080 },
  ]);
});

test('an unbounded or empty answer is rejected', async () => {
  resolve({ 'empty.example.com': [] });
  await expect(resolveTargetEgress(['https://empty.example.com'])).rejects.toThrow(
    'Target endpoint has no bounded public IPv4 route.',
  );
  resolve({ 'wide.example.com': Array.from({ length: 17 }, (_, i) => `203.0.113.${String(i)}`) });
  await expect(resolveTargetEgress(['https://wide.example.com'])).rejects.toThrow(
    'Target endpoint has no bounded public IPv4 route.',
  );
});
