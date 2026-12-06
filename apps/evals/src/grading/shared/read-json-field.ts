import type { CheckFinding } from '@malm/eval-contracts';

/** Missing is undefined, distinct from JSON null. Read only own fields. */
export const readJsonField = (
  value: CheckFinding['observation'],
  path: string[],
): CheckFinding['observation'] | undefined => {
  let current: CheckFinding['observation'] | undefined = value;
  for (const key of path) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) {
      return undefined;
    }
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/u.test(key)) {
        return undefined;
      }
      current = current[Number(key)];
    } else {
      current = current[key];
    }
  }
  return current;
};
