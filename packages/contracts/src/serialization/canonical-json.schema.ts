import { z } from 'zod';

/** JSON scalar leaves: boolean, null, number and string. */
export const jsonPrimitiveSchema = z.union([z.boolean(), z.null(), z.number(), z.string()]);

const maxPathLength = 200;

// Keys are client text: drop control characters and cap the length so the error stays printable.
const formatJsonPath = (path: Array<string | number>): string => {
  let text = '';
  for (const segment of path) {
    if (typeof segment === 'number') {
      text += `[${String(segment)}]`;
    } else {
      const key = segment.replace(/\p{Cc}/gu, '');
      text += text === '' ? key : `.${key}`;
    }
  }
  if (text === '') {
    return '$';
  }
  return text.length > maxPathLength ? `${text.slice(0, maxPathLength).toWellFormed()}…` : text;
};

/** Returns the path of the first ill-formed string, or of the object holding an ill-formed key. */
const findUnpairedSurrogate = (
  value: z.infer<typeof jsonValueSchema>,
  path: Array<string | number>,
): Array<string | number> | null => {
  if (typeof value === 'string') {
    return value.isWellFormed() ? null : [...path];
  }
  if (Array.isArray(value)) {
    for (const [index, nested] of value.entries()) {
      path.push(index);
      const found = findUnpairedSurrogate(nested, path);
      path.pop();
      if (found) {
        return found;
      }
    }
    return null;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, nested] of Object.entries(value)) {
      if (!key.isWellFormed()) {
        return [...path];
      }
      path.push(key);
      const found = findUnpairedSurrogate(nested, path);
      path.pop();
      if (found) {
        return found;
      }
    }
  }
  return null;
};

/**
 * The single owner of UTF-16 well-formedness for canonical JSON. `z.json()` accepts
 * unpaired surrogates, and canonicalize 5 rejects them with a raw serializer error.
 * Parsing stays permissive so retained and internally written JSON still reads.
 */
export const unpairedSurrogateMessage = (value: z.infer<typeof jsonValueSchema>): string | null => {
  const path = findUnpairedSurrogate(value, []);
  return path === null
    ? null
    : `Field "${formatJsonPath(path)}" contains an unpaired UTF-16 surrogate; send well-formed Unicode text.`;
};

/** Any JSON value. Does not reject unpaired surrogates; `canonicalJson` does. */
export const jsonValueSchema = z.json();
/** Loose input accepted by `toJsonValue`: JSON, `undefined` or an object to copy. */
export const jsonInputSchema = z.custom<z.infer<typeof jsonValueSchema> | undefined | object>();
/** Arbitrary runtime values parsed before logging, tracing or redaction. */
export const runtimeValueSchema = z.union([
  z.json(),
  z.looseObject({}),
  z.bigint(),
  z.symbol(),
  z.undefined(),
]);
/** Plain object of string keys to JSON values; rejects arrays and class instances by prototype. */
export const jsonObjectSchema = z.record(z.string(), z.json()).refine((value) => {
  return Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
});
/** Canonical JSON output: UTF-8 bytes plus the lowercase hex SHA-256 of those bytes. */
export const canonicalJsonSchema = z
  .object({ bytes: z.instanceof(Uint8Array), hash: z.string() })
  .strict();
export const canonicalizedJsonSchema = z.union([z.string(), z.undefined()]);
/** Function contract for the RFC 8785 canonicalize package used by `canonicalJson`. */
export const canonicalizerSchema = z.function({
  input: z.tuple([z.json()]),
  output: canonicalizedJsonSchema,
});
