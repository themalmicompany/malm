import { z } from 'zod';

export const cliPackageSchema = z.object({ version: z.string() });
export const cliPublishManifestSchema = z.record(z.string(), z.json());
