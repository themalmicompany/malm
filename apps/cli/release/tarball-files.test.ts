import { expect, test } from 'vitest';
import { assertReleaseTarball, releaseTarballViolations } from './tarball-files.ts';

const allowed = [
  'package/',
  'package/package.json',
  'package/README.md',
  'package/LICENSE',
  'package/LICENSE.md',
  'package/CHANGELOG.md',
  'package/server-images.json',
  'package/dist/',
  'package/dist/index.js',
  'package/dist/chunks/cli-abc123.js',
  'package/.claude-plugin/plugin.json',
  'package/.codex-plugin/plugin.json',
  'package/charts/malm/Chart.yaml',
  'package/infra/compose/compose.yaml',
  'package/infra/kubernetes/trials/local-k3s-apparmor.Dockerfile',
  'package/skills/',
  'package/skills/malm-eval-setup/SKILL.md',
];

test('the allowlisted release tarball passes', () => {
  expect(releaseTarballViolations(allowed)).toStrictEqual([]);
  expect(() => {
    assertReleaseTarball(allowed);
  }).not.toThrow();
});

test('entries outside the allowlist fail and are named', () => {
  expect(
    releaseTarballViolations([...allowed, 'package/src/index.ts', 'package/.env']),
  ).toStrictEqual(['package/.env', 'package/src/index.ts']);
  expect(() => {
    assertReleaseTarball([...allowed, 'package/src/index.ts', 'package/.env']);
  }).toThrow('package/.env, package/src/index.ts');
});

test('denied names fail even under an allowed directory', () => {
  expect(
    releaseTarballViolations([
      'package/dist/index.js',
      'package/dist/.env.local',
      'package/dist/secrets.pem',
      'package/dist/tls.key',
      'package/dist/.npmrc',
      'package/dist/index.test.js',
      'package/dist/index.js.map',
    ]),
  ).toStrictEqual([
    'package/dist/.env.local',
    'package/dist/.npmrc',
    'package/dist/index.js.map',
    'package/dist/index.test.js',
    'package/dist/secrets.pem',
    'package/dist/tls.key',
  ]);
});
