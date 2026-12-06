import { z } from 'zod';

export const rustInstallationSchema = z.object({ installs: z.record(z.string(), z.json()) });
