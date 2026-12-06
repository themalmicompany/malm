import { createHash } from 'node:crypto';

import canonicalizePackage from 'canonicalize';
import type { z } from 'zod';
import { ApiError } from '../platform/api-error.ts';
import type { canonicalJsonSchema, runtimeValueSchema } from './canonical-json.schema.ts';
import {
  canonicalizerSchema,
  jsonInputSchema,
  jsonObjectSchema,
  jsonValueSchema,
  unpairedSurrogateMessage,
} from './canonical-json.schema.ts';

export type JsonValue = z.infer<typeof jsonValueSchema>;
export type JsonInput = z.infer<typeof jsonInputSchema>;
export type RuntimeValue = z.infer<typeof runtimeValueSchema>;
export type JsonObject = z.infer<typeof jsonObjectSchema>;
export type CanonicalJson = z.infer<typeof canonicalJsonSchema>;

/** Type guard for a plain JSON object, not an array or class instance. */
export function isJsonObject(value: RuntimeValue): value is JsonObject {
  return jsonObjectSchema.safeParse(value).success;
}

function serializeCanonicalJson(value: JsonValue): string | undefined {
  return canonicalizerSchema.parse(canonicalizePackage)(value);
}

/** Names the field when serialization failed on an unpaired surrogate. */
function rejectIllFormedUnicode(value: JsonValue): void {
  const message = unpairedSurrogateMessage(value);
  if (message !== null) {
    throw new ApiError(400, 'INVALID_UNICODE_STRING', message);
  }
}

/**
 * RFC 8785 bytes plus their SHA-256. Throws ApiError 400 `INVALID_UNICODE_STRING`
 * on unpaired surrogates; non-JSON input fails validation with a ZodError.
 */
export function canonicalJson(value: JsonValue): CanonicalJson {
  let serialized: string | undefined;
  try {
    serialized = serializeCanonicalJson(value);
  } catch (error) {
    // Validate only on failure, so hashing well-formed values costs no extra pass.
    rejectIllFormedUnicode(value);
    throw error;
  }
  if (serialized === undefined) {
    throw new TypeError('Value is not valid I-JSON');
  }

  const bytes = Buffer.from(serialized, 'utf8');
  return {
    bytes,
    hash: createHash('sha256').update(bytes).digest('hex'),
  };
}

/** Whether two loose values canonicalize to the same JSON. */
export function sameJson(left: JsonInput, right: JsonInput): boolean {
  return canonicalJson(toJsonValue(left)).hash === canonicalJson(toJsonValue(right)).hash;
}

/** Lowercase hex SHA-256 of the given bytes. */
export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Parse text as JSON, rejecting anything that is not a JSON value. */
export function parseJson(source: string): JsonValue {
  return jsonValueSchema.parse(JSON.parse(source));
}

/** Names a rejected object by its constructor without echoing its contents. */
function javascriptTypeName(value: object): string {
  const constructorValue: unknown = value.constructor;
  if (
    typeof constructorValue === 'function' &&
    typeof constructorValue.name === 'string' &&
    constructorValue.name !== ''
  ) {
    return constructorValue.name;
  }
  return 'object';
}

/**
 * Copy a loose value into JSON for canonicalization. Drops `undefined` object
 * entries. Throws TypeError, naming the JavaScript type but never echoing the
 * value, for anything JSON cannot represent: `undefined` at the top level or in
 * an array, non-finite numbers, bigint, symbol, function, and objects that are not
 * plain (`Object.prototype` or null prototype), which covers Date, Map, Set,
 * typed arrays, Buffer and class instances.
 */
export function toJsonValue(value: JsonInput): JsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Value of type number is not valid JSON: expected a finite number');
    }
    return value;
  }
  if (typeof value === 'bigint' || typeof value === 'symbol' || typeof value === 'function') {
    throw new TypeError(`Value of type ${typeof value} is not valid JSON`);
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(jsonInputSchema.parse(item)));
  }
  if (value !== undefined) {
    if (
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    ) {
      throw new TypeError(
        `Value of type ${javascriptTypeName(value)} is not valid JSON: expected a plain object`,
      );
    }
    const result: { [key: string]: JsonValue } = {};
    for (const [key, nested] of Object.entries(value)) {
      if (nested !== undefined) {
        result[key] = toJsonValue(jsonInputSchema.parse(nested));
      }
    }
    return result;
  }
  throw new TypeError('Value is not valid JSON');
}
