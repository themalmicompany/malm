import { z } from 'zod';

// One retired noun, matched as a word or an identifier. Case stays in the pattern so the
// replacement word can be case-aware.
export const vocabularyPatternSchema = z.object({
  id: z.string(),
  pattern: z.string(),
  replacement: z.string(),
  // "code" leaves prose alone, where a retired plural can also be a verb ("every evaluation runs").
  scope: z.enum(['all', 'code']).default('all'),
  // A dropped lowercase vendor prefix keeps the retained word lowercase (`clerkUserId` -> `userId`).
  lowercaseFirst: z.boolean().default(false),
});

export const retiredSchema = z.array(vocabularyPatternSchema);

export const allowlistSchema = z.record(
  z.string(),
  z.record(z.string(), z.number().int().nonnegative()),
);

export type VocabularyPattern = z.infer<typeof vocabularyPatternSchema>;
export type Allowlist = z.infer<typeof allowlistSchema>;
