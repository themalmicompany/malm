import { sql } from 'drizzle-orm';
import type { ObjectStore } from '@malm/object-storage';
import { ApiError, parseJson } from '@malm/contracts';
import { publicationBundleSchema } from '@malm/eval-contracts';
import { readPublicationBytes } from './content.ts';
import { publicPointerSchema } from './publication.schema.ts';
import type { Database } from '../../database/connection.ts';

export const createPublicReportReader = (pool: Database, store: ObjectStore, bucket: string) => {
  const missing = () => new ApiError(404, 'NOT_FOUND', 'Public report not found.');
  const pointer = async (kind: 'report' | 'definition', slug: string) => {
    const result = await pool.execute(sql`SELECT * FROM malm.public_publication(${kind}, ${slug})`);
    if (!result.rows.length) {
      throw missing();
    }
    return publicPointerSchema.parse(result.rows[0]);
  };
  const load = async (kind: 'report' | 'definition', slug: string) => {
    const ref = await pointer(kind, slug);
    const bundle = publicationBundleSchema.parse(
      parseJson((await readPublicationBytes(store, { bucket, ...ref.approved })).toString('utf8')),
    );
    if (
      bundle.kind !== kind ||
      bundle.slug !== slug ||
      ref.approved.key !== `publications/${kind}/${slug}/${bundle.revision}/manifest.json`
    ) {
      throw missing();
    }
    const current = await pointer(kind, slug);
    if (current.approved.sha256 !== ref.approved.sha256) {
      throw missing();
    }
    return { ref, bundle };
  };
  return {
    pointer,
    load,
    missing,
  };
};
