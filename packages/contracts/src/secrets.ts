import { parseJson, type JsonValue } from './serialization/canonical-json.ts';

const addJsonStrings = (secrets: Set<string>, parsed: JsonValue) => {
  const pending = [parsed];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'string' && item) {
      secrets.add(item);
    } else if (Array.isArray(item)) {
      pending.push(...item);
    } else if (item && typeof item === 'object') {
      pending.push(...Object.values(item));
    }
  }
};

/**
 * Credential files may be parsed/reformatted by tools, so protect their string
 * values too. Returns the original values plus every non-empty string found in
 * values that parse as JSON.
 */
export const connectionRedactionValues = (values: string[]) => {
  const secrets = new Set(values.filter(Boolean));
  for (const value of values) {
    let parsed: JsonValue;
    try {
      parsed = parseJson(value);
    } catch {
      continue;
    }
    addJsonStrings(secrets, parsed);
  }
  return [...secrets];
};
