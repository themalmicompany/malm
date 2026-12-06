import { z } from 'zod';

/** Exact `MAJOR.MINOR.PATCH` with no prerelease, build metadata or leading zeros. */
export const cliVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

export const cliVersionSchema = z
  .string()
  .regex(
    cliVersionPattern,
    'MIN_CLI_VERSION must be an exact MAJOR.MINOR.PATCH version, for example 0.4.0.',
  );
