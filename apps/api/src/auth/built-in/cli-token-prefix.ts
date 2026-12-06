/**
 * Built-in CLI login credentials. The prefixes let the request hook route a
 * credential before any database read, and neither starts with `malm_`, which
 * routes to organization API keys. Only the SHA-256 hash of a token is stored,
 * so the prefix is the only readable part.
 */
export const CLI_ACCESS_TOKEN_PREFIX = 'mcli_at_';
export const CLI_REFRESH_TOKEN_PREFIX = 'mcli_rt_';

/**
 * True for any built-in CLI credential, access or refresh. Neither is an
 * organization API key and only an access token with the OAuth header is a
 * request credential, so the hook refuses the rest without calling a verifier.
 */
export const isBuiltInCliCredential = (secret: string) =>
  secret.startsWith(CLI_ACCESS_TOKEN_PREFIX) || secret.startsWith(CLI_REFRESH_TOKEN_PREFIX);
