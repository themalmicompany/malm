import { isDeepStrictEqual } from 'node:util';
import type { CheckFinding } from '@malm/eval-contracts';
import type { McpObservation, NativeToolObservation } from '../../evidence/observations.schema.ts';
import { readJsonField } from '../shared/read-json-field.ts';

/** Extra input fields are allowed; all configured fields must match. */
export const matchToolArguments = (
  call: McpObservation | NativeToolObservation,
  fields: Array<{ path: string[]; value: CheckFinding['observation'] }>,
): boolean =>
  fields.every(({ path, value }) => {
    const actual = readJsonField(call.arguments, path);
    return actual !== undefined && isDeepStrictEqual(actual, value);
  });
