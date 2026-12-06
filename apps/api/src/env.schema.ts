import { z } from 'zod';
import { parseJson } from '@malm/contracts';

/** An unset setting may arrive from Compose as an empty string; empty means absent. */
export const blankIsUnset = <Schema extends z.ZodType>(schema: Schema) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional());

/** A setting that carries JSON; text that is not JSON reaches `schema` unchanged so it reports the error. */
export const jsonEnv = <Schema extends z.ZodType>(schema: Schema) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') {
      return value;
    }
    try {
      return parseJson(value);
    } catch {
      return value;
    }
  }, schema);
