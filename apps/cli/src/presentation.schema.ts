import { z } from 'zod';

/** A `next_action`: the argv to run next, plus whatever the command adds (cwd). */
export const argvActionSchema = z.looseObject({ argv: z.array(z.string()) });
