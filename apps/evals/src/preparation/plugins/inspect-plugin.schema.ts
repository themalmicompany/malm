import { z } from 'zod';

export const pluginManifestSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/u),
  version: z.string().optional(),
  $schema: z.string().optional(),
  skills: z.union([z.string(), z.array(z.string())]).optional(),
  mcpServers: z.union([z.string(), z.array(z.string()), z.record(z.string(), z.json())]).optional(),
  hooks: z.json().optional(),
  agents: z.json().optional(),
  commands: z.json().optional(),
  extensions: z.record(z.string(), z.json()).optional(),
});
export const pluginPackageSchema = z.object({
  name: z.string().min(1),
  version: z.string().optional(),
  main: z.string().optional(),
  exports: z.json().optional(),
});
export const pluginMcpConfigSchema = z.union([
  z.object({ mcpServers: z.record(z.string(), z.json()) }),
  z.record(z.string(), z.json()).transform((mcpServers) => ({ mcpServers })),
]);
export const missingPluginFileSchema = z.object({ code: z.literal('ENOENT') });
