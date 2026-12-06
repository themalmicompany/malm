import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** The CLI's local home; MALM_HOME overrides it for isolated profiles and tests. */
export const malmHome = (): string => resolve(process.env['MALM_HOME'] ?? join(homedir(), '.malm'));
