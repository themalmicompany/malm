import { afterEach, expect, test, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { parseJson, isJsonObject } from '@malm/contracts';
import { readBuilderSecurityProfile, readTrialSecurityProfile } from './container-security.ts';

vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }));
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

test('AppArmor hosts require enforcing profiles even with the local opt-in', async () => {
  vi.stubEnv('MALM_LOCAL_INTERNAL_BUILDER', '1');
  vi.mocked(readFile)
    .mockResolvedValueOnce('Y\n')
    .mockResolvedValueOnce('malm-build-v1 (complain)\n');
  await expect(readBuilderSecurityProfile()).rejects.toThrow('enforcing malm-build-v1');
  vi.mocked(readFile)
    .mockResolvedValueOnce('Y\n')
    .mockResolvedValueOnce('malm-trial-v1 (complain)\n');
  await expect(readTrialSecurityProfile()).rejects.toThrow('enforcing malm-trial-v1');
});

test('cloud preparation and trials select their distinct enforcing profiles', async () => {
  for (const [read, profile] of [
    [readBuilderSecurityProfile, 'malm-build-v1'],
    [readTrialSecurityProfile, 'malm-trial-v1'],
  ] as const) {
    vi.mocked(readFile)
      .mockResolvedValueOnce('Y\n')
      .mockResolvedValueOnce(`${profile} (enforce)\n`);
    expect(await read()).toBe('apparmor-v1');
  }
});

test('kernels without AppArmor retain the explicit trusted local build opt-in', async () => {
  vi.mocked(readFile).mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  vi.stubEnv('MALM_LOCAL_INTERNAL_BUILDER', '');
  await expect(readBuilderSecurityProfile()).rejects.toThrow('enforcing malm-build-v1');
  vi.stubEnv('MALM_LOCAL_INTERNAL_BUILDER', '1');
  expect(await readBuilderSecurityProfile()).toBe('internal-local-v1');
  expect(await readTrialSecurityProfile()).toBe('internal-local-v1');
});

test('builder audit sockets remain denied with the unsupported errno handled by shadow tools', () => {
  const policy = parseJson(
    readFileSync(
      new URL('../preparation/docker/build/rootless-seccomp.json', import.meta.url),
      'utf8',
    ),
  );
  if (!isJsonObject(policy) || !Array.isArray(policy['syscalls'])) {
    throw new Error('Builder syscall policy is missing.');
  }
  const socketRules = policy['syscalls'].filter(
    (rule) =>
      isJsonObject(rule) && Array.isArray(rule['names']) && rule['names'].includes('socket'),
  );
  expect(
    socketRules.filter((rule) => isJsonObject(rule) && rule['action'] === 'SCMP_ACT_ERRNO'),
  ).toStrictEqual([
    {
      names: ['socket'],
      action: 'SCMP_ACT_ERRNO',
      errnoRet: 97,
      args: [
        { index: 0, value: 16, op: 'SCMP_CMP_EQ' },
        { index: 2, value: 9, op: 'SCMP_CMP_EQ' },
      ],
    },
  ]);
  expect(
    socketRules.filter(
      (rule) =>
        isJsonObject(rule) &&
        rule['action'] === 'SCMP_ACT_ALLOW' &&
        Array.isArray(rule['args']) &&
        rule['args'].some((arg) => isJsonObject(arg) && arg['index'] === 0 && arg['value'] === 16),
    ),
  ).toStrictEqual([
    {
      names: ['socket'],
      action: 'SCMP_ACT_ALLOW',
      args: [
        { index: 0, value: 16, op: 'SCMP_CMP_EQ' },
        { index: 2, value: 9, op: 'SCMP_CMP_NE' },
      ],
    },
  ]);
});
