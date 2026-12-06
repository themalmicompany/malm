import { z } from 'zod';

export const installedPackageSchema = z.object({ name: z.string(), version: z.string() });
