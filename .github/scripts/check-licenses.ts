// Checks shipped dependency licenses and first-party license fields, and keeps THIRD_PARTY_LICENSES.md current.
// Usage: node --experimental-strip-types .github/scripts/check-licenses.ts [--write]
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseJson } from '@malm/contracts';
import type { z } from 'zod';
import {
  lockSchema,
  manifestSchema,
  platformSchema,
  pnpmLicensesSchema,
} from './check-licenses.schema.ts';

type Entry = { source: string; name: string; version: string; license: string; native?: boolean };
// pin: text in a tracked file that fixes this version, so a bump without a matching row update fails.
type Manual = Entry & { pin: string };

// Permissive licenses, plus weak copyleft that Apache-2.0 code may use. Anything else needs a decision.
const allowed = new Set([
  '0BSD',
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MPL-2.0',
  'PostgreSQL',
  'PSF-2.0',
  'Python-2.0',
  'Unlicense',
  'Zlib',
]);

// Not resolved from a lockfile, so checked by hand. Update this list with the pin.
const python = (name: string, version: string, license: string): Manual => ({
  source: 'python',
  name,
  version,
  license,
  pin: `${name}==${version}`,
});
const image = (name: string, version: string, license: string): Manual => ({
  source: 'image',
  name,
  version,
  license,
  pin: `${name}:${version}`,
});

const manual: Manual[] = [
  python('harbor', '0.22.0', 'Apache-2.0'),
  python('harbor-rewardkit', '0.2.3', 'Apache-2.0'),
  python('kubernetes', '37.0.1', 'Apache-2.0'),
  image('node', '22.23.5-bookworm-slim', 'MIT'),
  image('python', '3.12.16-slim-bookworm', 'PSF-2.0'),
  image('postgres', '18.7-bookworm', 'PostgreSQL'),
  {
    ...image('rancher/k3s', 'v1.33.4-k3s1', 'Apache-2.0'),
    pin: 'rancher/k3s:v1.33.4-k3s1@sha256:31a85202039b95a75781d537b35e5756ded4b43949f8e1f9f3db8e69d3b73497',
  },
  image('redis', '8.12.0-alpine', 'AGPL-3.0-only OR SSPL-1.0 OR LicenseRef-RSALv2'),
  image('moby/buildkit', 'v0.34.2-rootless', 'Apache-2.0'),
  {
    source: 'binary',
    name: 'kubectl',
    version: 'v1.36.7',
    license: 'Apache-2.0',
    pin: 'KUBECTL_VERSION=v1.36.7',
  },
];

// Decided exceptions, keyed `source:name@version` so a new version is decided again.
// Each value names who decided and where.
const exceptions = new Map<string, string>([
  [
    'image:redis@8.12.0-alpine',
    'Duc, 27 Nov 2026 (FOUND-261): unmodified Redis runs as its own service under the AGPL-3.0 option.',
  ],
]);

const isAllowed = (expression: string): boolean => {
  // shortcut: no SPDX precedence parser; an expression mixing AND and OR needs a decision instead.
  if (expression.includes(' AND ') && expression.includes(' OR ')) {
    return false;
  }
  const bare = expression.replaceAll(/[()]/gu, '').trim();
  if (bare.includes(' OR ')) {
    return bare.split(' OR ').some(isAllowed);
  }
  if (bare.includes(' AND ')) {
    return bare.split(' AND ').every(isAllowed);
  }
  return allowed.has(bare) || /^LGPL-[23]\.\d+-(only|or-later)$/u.test(bare);
};
assert(
  isAllowed('(MIT OR Apache-2.0)') && isAllowed('MIT AND ISC') && isAllowed('LGPL-3.0-or-later'),
);
assert(!isAllowed('GPL-3.0-only') && !isAllowed('GPL-3.0-only AND (MIT OR Apache-2.0)'));
assert(!isAllowed('(MIT OR Apache-2.0) AND SSPL-1.0') && !isAllowed('UNKNOWN'));

const readJson = <T extends z.ZodType>(path: string, schema: T): z.infer<T> =>
  schema.parse(parseJson(readFileSync(path, 'utf8')));

const workspace = (): Entry[] => {
  const output = execFileSync('pnpm', ['licenses', 'list', '--prod', '--json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 ** 2,
  });
  const byLicense = pnpmLicensesSchema.parse(parseJson(output));
  return Object.entries(byLicense).flatMap(([license, packages]) =>
    packages.flatMap(({ name, versions, paths }) =>
      versions.map((version, index) => {
        const directory = paths[index];
        if (directory === undefined) {
          throw new Error(`pnpm licenses list gave no path for ${name}@${version}`);
        }
        const manifest = readJson(`${directory}/package.json`, platformSchema);
        // pnpm installs only this platform's native builds, so they are checked here but kept out of the report.
        const native = manifest.os !== undefined || manifest.cpu !== undefined;
        return { source: 'pnpm workspace', name, version, license, native };
      }),
    ),
  );
};

const deployment = (directory: string): Entry[] => {
  const lock = readJson(`${directory}/package-lock.json`, lockSchema);
  return Object.entries(lock.packages)
    .filter(([path, item]) => path !== '' && item.dev !== true)
    .map(([path, item]) => ({
      source: directory,
      name: path.replace(/^.*node_modules\//u, ''),
      version: item.version ?? 'unknown',
      license: item.license ?? 'UNKNOWN',
    }));
};

const firstParty = (): string[] => {
  const manifests = execFileSync('git', ['ls-files', '*package.json'], { encoding: 'utf8' })
    .split('\n')
    // Fixture projects stand in for a user's project, so their license is fixture content.
    .filter((path) => path !== '' && !path.startsWith('fixtures/'));
  return manifests.flatMap((path) => {
    const { license } = readJson(path, manifestSchema);
    return license === 'Apache-2.0'
      ? []
      : [`${path}: license is ${license ?? 'missing'}, expected Apache-2.0`];
  });
};

const entries = [
  ...workspace(),
  ...deployment('apps/api/deployment'),
  ...deployment('apps/evals/deployment'),
  ...manual,
].sort(
  (a, b) =>
    a.source.localeCompare(b.source) ||
    a.name.localeCompare(b.name) ||
    a.version.localeCompare(b.version),
);

const pinned = (pin: string): boolean => {
  try {
    execFileSync(
      'git',
      ['grep', '-q', '-F', '-e', pin, '--', '.', ':!THIRD_PARTY_LICENSES.md', ':!.github/scripts'],
      { stdio: 'ignore' },
    );
    return true;
  } catch {
    return false;
  }
};

const failures = [
  ...firstParty(),
  ...manual
    .filter((entry) => !pinned(entry.pin))
    .map(
      (entry) =>
        `${entry.source}: ${entry.name}@${entry.version} is no longer pinned as "${entry.pin}". Update its row in the manual list of .github/scripts/check-licenses.ts and recheck its license.`,
    ),
  ...entries
    .filter(
      (entry) =>
        !isAllowed(entry.license) &&
        !exceptions.has(`${entry.source}:${entry.name}@${entry.version}`),
    )
    .map(
      (entry) =>
        `${entry.source}: ${entry.name}@${entry.version} has ${entry.license}, which is not allowed. Replace it, or record the decision in exceptions in .github/scripts/check-licenses.ts under "${entry.source}:${entry.name}@${entry.version}".`,
    ),
];

const report = [
  '# Third-party licenses',
  '',
  'Generated by `node --experimental-strip-types .github/scripts/check-licenses.ts --write`. Do not edit by hand.',
  'npm rows come from the lockfiles (production dependencies only). Python and image rows are pinned in Dockerfiles, workflows and Kubernetes files and are checked by hand; an image row names the main program, not every OS package inside it.',
  'Not covered yet: advisories for Python packages, unpinned transitive Python dependencies, the npm packages that the mcp-readiness and judge images install at build time, and native npm builds for other platforms.',
  '',
  '| Source | Package | Version | License |',
  '| --- | --- | --- | --- |',
  ...entries
    .filter((entry) => entry.native !== true)
    .map((entry) => `| ${entry.source} | ${entry.name} | ${entry.version} | ${entry.license} |`),
  '',
].join('\n');

const path = 'THIRD_PARTY_LICENSES.md';
if (process.argv.includes('--write')) {
  writeFileSync(path, report);
} else if (readFileSync(path, 'utf8') !== report) {
  failures.push(
    `${path} is out of date. Run: node --experimental-strip-types .github/scripts/check-licenses.ts --write`,
  );
}

if (failures.length > 0) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(
  `${String(entries.length)} dependency licenses and every first-party license field are allowed.`,
);
