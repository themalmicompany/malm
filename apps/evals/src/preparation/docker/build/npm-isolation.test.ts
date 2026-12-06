import { expect, test } from 'vitest';
import { npmIsolationFlags } from './npm-isolation.ts';

test('pins the registry and keeps user and global config paths distinct', () => {
  const flags = npmIsolationFlags('semver');
  expect(flags).toContain('--registry=https://registry.npmjs.org');
  const userconfig = flags.find((flag) => flag.startsWith('--userconfig='));
  const globalconfig = flags.find((flag) => flag.startsWith('--globalconfig='));
  expect(userconfig).toBeDefined();
  expect(globalconfig).toBeDefined();
  // npm exits 1 ("double-loading config") when the same path is loaded as both
  // the user and global config, so the two must never match.
  expect(userconfig).not.toBe(globalconfig);
});

test('pins a scoped registry only for scoped packages', () => {
  expect(npmIsolationFlags('@acme/tool')).toContain('--@acme:registry=https://registry.npmjs.org');
  expect(npmIsolationFlags('semver')).not.toContain('--@acme:registry=https://registry.npmjs.org');
});
