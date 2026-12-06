/**
 * npm CLI flags that pin the registry and isolate the solve from any host
 * user or global npmrc.
 *
 * The user and global config paths must differ: npm exits with
 * "double-loading config" when the same path is loaded as both the user and
 * global config (e.g. `--userconfig=/dev/null --globalconfig=/dev/null`).
 */
export const npmIsolationFlags = (pkg: string): string[] => {
  const scope = pkg.startsWith('@') ? pkg.slice(0, pkg.indexOf('/')) : undefined;
  return [
    '--registry=https://registry.npmjs.org',
    '--userconfig=/dev/null',
    '--globalconfig=/nonexistent',
    ...(scope ? [`--${scope}:registry=https://registry.npmjs.org`] : []),
  ];
};
