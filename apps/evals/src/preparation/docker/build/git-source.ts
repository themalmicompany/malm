const HTTPS_AUTHORITY = /^https:\/\/[^/@%]+\//u;
const UNSAFE_URL = /[^\x21-\x7e]|[\\?#]|%(?![\dA-Fa-f]{2})/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const CLONE_SUFFIX_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);

export const buildctlGitSourceArguments = (source: { url: string; revision: string }) => {
  const { url, revision } = source;
  const parsed = URL.parse(url);
  if (
    url.length > 2048 ||
    !HTTPS_AUTHORITY.test(url) ||
    UNSAFE_URL.test(url) ||
    !parsed ||
    /(^|\.)xn--/u.test(parsed.hostname) ||
    parsed.pathname === '/'
  ) {
    throw new Error('Use a public HTTPS Git clone URL without credentials, query or fragment.');
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/u, '') || '/';
  if (!parsed.pathname.endsWith('.git')) {
    // The pinned Dockerfile frontend otherwise treats HTTPS as an HTTP context.
    if (!CLONE_SUFFIX_HOSTS.has(parsed.hostname) || parsed.port || parsed.pathname === '/') {
      throw new Error('Use the provider’s HTTPS clone URL ending in .git.');
    }
    parsed.pathname += '.git';
  }
  if (!COMMIT.test(revision)) {
    throw new Error('Use a full 40-character Git commit ID.');
  }
  const opts = new URLSearchParams({
    submodules: 'false',
    checksum: revision,
    'keep-git-dir': 'true',
  });
  return ['--opt', `context:malm-git=${parsed.href}?${opts}#${revision}`];
};
