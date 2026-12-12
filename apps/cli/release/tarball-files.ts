// The release tarball may ship only the built CLI, its Skills and the plugin
// manifests that load them. Every other entry, including anything that looks
// like a secret or a test fixture, fails the release before publication.
// `package/` directory entries are ignored because they carry no content of
// their own.
const allowedFiles = new Set([
  'package/package.json',
  'package/README.md',
  'package/CHANGELOG.md',
  'package/server-images.json',
]);

const allowedPrefixes = [
  'package/.claude-plugin/',
  'package/.codex-plugin/',
  'package/charts/malm/',
  'package/dist/',
  'package/infra/compose/',
  'package/infra/kubernetes/trials/',
  'package/skills/',
];

// LICENSE, LICENSE.md, LICENSE.txt and similar variants are all allowed.
const allowedLicense = /^package\/LICENSE(?:\.[^/]+)?$/;

const deniedNames = [
  /(^|\/)\.env[^/]*(?=\/|$)/u, // .env, .env.local, .env.example
  /\.pem$/u,
  /\.key$/u,
  /(^|\/)\.npmrc$/u,
  /\.test\.[^/]+$/u,
  /\.map$/u, // build.ts does not emit source maps, so a map is never intentional
];

const isAllowed = (entry: string): boolean =>
  allowedFiles.has(entry) ||
  allowedLicense.test(entry) ||
  allowedPrefixes.some((prefix) => entry.startsWith(prefix));

export const releaseTarballViolations = (entries: readonly string[]): string[] => {
  const violations = new Set<string>();
  for (const entry of entries) {
    if (entry.endsWith('/')) {
      continue;
    }
    if (deniedNames.some((pattern) => pattern.test(entry)) || !isAllowed(entry)) {
      violations.add(entry);
    }
  }
  return [...violations].sort();
};

export const assertReleaseTarball = (entries: readonly string[]): void => {
  const violations = releaseTarballViolations(entries);
  if (violations.length > 0) {
    throw new Error(
      `Release tarball contains files outside the allowlist: ${violations.join(', ')}`,
    );
  }
};
