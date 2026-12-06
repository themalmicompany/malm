import { z } from 'zod';

const text = (max: number) => z.string().min(1).max(max);

export const mtestSnapshotLabelSchema = z.object({ id: z.uuid(), name: text(200) }).strict();

/** The exact GraphQL issue shape the pinned document requests. */
export const mtestSnapshotIssueSchema = z
  .object({
    id: z.uuid(),
    identifier: text(100),
    title: text(2000),
    description: z.string().max(100_000).nullable(),
    priority: z.number().int().min(0).max(4),
    archivedAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    state: z
      .object({ id: z.uuid(), name: text(200), type: text(100) })
      .strict()
      .nullable(),
    assignee: z.object({ id: z.uuid() }).strict().nullable(),
    team: z.object({ id: z.uuid(), key: text(50) }).strict(),
    project: z
      .object({ id: z.uuid(), name: text(500) })
      .strict()
      .nullable(),
    labels: z.object({ nodes: z.array(mtestSnapshotLabelSchema).max(100) }).strict(),
  })
  .strict();
export type MtestSnapshotIssue = z.infer<typeof mtestSnapshotIssueSchema>;

/** A GraphQL envelope; unknown top-level extensions are ignored. */
export const mtestSnapshotEnvelopeSchema = z.object({
  errors: z.array(z.unknown()).optional(),
  data: z.object({ issue: mtestSnapshotIssueSchema.nullable() }).strict().optional(),
});
