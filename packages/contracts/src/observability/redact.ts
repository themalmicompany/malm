/**
 * Replace known secrets, Bearer tokens, and key=value-shaped credentials
 * (api_key=..., token: ..., etc.) in free text with a placeholder.
 */
export const redactSecrets = (value: string, secrets: readonly string[]): string => {
  let result = value;
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (const form of [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]) {
      result = result.replaceAll(form, '[redacted]');
    }
  }
  return result
    .replace(/Bearer\s+[^\s"']+/giu, 'Bearer [redacted]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/giu, '$1[redacted]@')
    .replace(
      /((?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*)[^\r\n]+/giu,
      '$1[redacted]',
    )
    .replace(
      /((?:api[_-]?key|token|secret|password)["']?\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,"']+)/giu,
      '$1[redacted]',
    );
};
