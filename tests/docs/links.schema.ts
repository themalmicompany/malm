import { z } from 'zod';

const redirectSchema = z.object({
  source: z.string(),
  destination: z.string(),
});

/** Mintlify navigation mixes page strings with nested groups of pages and flags such as `expanded`. */
export type NavigationNode =
  string | boolean | NavigationNode[] | { [key: string]: NavigationNode };

const navigationNodeSchema: z.ZodType<NavigationNode> = z.lazy(() =>
  z.union([
    z.string(),
    z.boolean(),
    z.array(navigationNodeSchema),
    z.record(z.string(), navigationNodeSchema),
  ]),
);

export const docsConfigSchema = z.object({
  navigation: navigationNodeSchema,
  redirects: z.array(redirectSchema),
});

/** The parts of docs.json that render llms.txt. */
export type LlmsGroup = { group: string; pages: (string | LlmsGroup)[] };
const llmsGroupSchema: z.ZodType<LlmsGroup> = z.lazy(() =>
  z.object({ group: z.string(), pages: z.array(z.union([z.string(), llmsGroupSchema])) }),
);
export const llmsConfigSchema = z.object({
  description: z.string(),
  markdown: z.object({ instructions: z.array(z.string()) }),
  navigation: z.object({ groups: z.array(llmsGroupSchema) }),
});
