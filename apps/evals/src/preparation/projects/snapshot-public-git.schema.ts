import { z } from 'zod';

/** The fields Malm reads from a Claude Code `.claude-plugin/marketplace.json`. */
export const claudeMarketplaceSchema = z.object({
  metadata: z.object({ pluginRoot: z.string().optional() }).optional(),
  plugins: z.array(
    z.object({ name: z.string(), source: z.unknown(), version: z.string().optional() }),
  ),
});
/** The version a plugin manifest may declare. */
export const pluginVersionSchema = z.object({ version: z.string().optional() });
