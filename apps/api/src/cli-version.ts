import { cliVersionPattern } from './cli-version.schema.ts';

export type CliVersion = [number, number, number];

/** Parse only the exact three-part form; anything else is absent, not an error. */
export const parseCliVersion = (value: string): CliVersion | undefined => {
  if (!cliVersionPattern.test(value)) {
    return undefined;
  }
  const [major, minor, patch] = value.split('.').map(Number);
  return major === undefined || minor === undefined || patch === undefined
    ? undefined
    : [major, minor, patch];
};

export const compareCliVersions = (left: CliVersion, right: CliVersion): number => {
  for (const index of [0, 1, 2] as const) {
    const difference = left[index] - right[index];
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
};
