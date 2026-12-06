import { z } from 'zod';

// Node system errors (fs, child_process, net, dns) carry a string `code` such as ENOENT.
export const systemErrorSchema = z.object({ code: z.string() });

// A failed child process (execFile) carries its numeric exit status as `code`.
export const commandFailureSchema = z.object({ code: z.number() });
