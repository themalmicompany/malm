import { customType } from 'drizzle-orm/pg-core';
import type { z } from 'zod';

/**
 * A `jsonb` column backed by one Zod schema. The schema parses on write, so a
 * malformed value never reaches the row, and again on read, so a row written by
 * an older or unknown writer cannot silently reach a caller.
 *
 * Rows written through this type always hold the schema's output shape, which
 * makes `z.infer` the right column type everywhere.
 */
export const typedJson = <T>(schema: z.ZodType<T>, columnName: string) => {
  const parse = (value: unknown) => {
    try {
      return schema.parse(value);
    } catch (cause) {
      throw new Error(`Invalid JSON value in ${columnName}`, { cause });
    }
  };
  return customType<{ data: T; driverData: unknown }>({
    dataType: () => 'jsonb',
    toDriver: (value) => JSON.stringify(parse(value)),
    fromDriver: parse,
  })(columnName.slice(columnName.lastIndexOf('.') + 1));
};

/** SQL list of quoted enum literals, so a CHECK keeps the Zod enum as its one source. */
export const enumValues = (schema: { readonly options: readonly string[] }) =>
  schema.options.map((value) => `'${value.replaceAll("'", "''")}'`).join(', ');
