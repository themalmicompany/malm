import { ApiError } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import { publicationParamsSchema, publicPublicationSchema } from '@malm/eval-contracts';
import { readPublicationBytes } from './content.ts';
import { createPublicReportReader } from './reader.ts';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../../database/connection.ts';
import { requestTransferSignal } from '../transfer.ts';

export const publicPublicationRoutes = (
  api: FastifyInstance,
  pool: Database,
  { store, bucket }: { store: ObjectStore; bucket: string },
) => {
  const { pointer, load, missing } = createPublicReportReader(pool, store, bucket);
  const base = '/v1/public/publications/:slug';
  // One public path carries both publication kinds; the slug is unique across them.
  const loadPublication = async (slug: string) => {
    try {
      return await load('report', slug);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) {
        throw error;
      }
      return await load('definition', slug);
    }
  };
  api.get(base, { config: { access: 'public' } }, async (request, reply) => {
    const { slug } = publicationParamsSchema.parse(request.params);
    const { bundle } = await loadPublication(slug);
    return reply
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .send(
        publicPublicationSchema.parse({
          kind: bundle.kind,
          slug,
          revision: bundle.revision,
          projection: bundle.projection,
          files: bundle.files.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })),
        }),
      );
  });
  api.get(`${base}/files/*`, { config: { access: 'public' } }, async (request, reply) => {
    const params = publicationParamsSchema.parse(request.params);
    const transfer = requestTransferSignal(request, reply);
    try {
      const { ref, bundle } = await loadPublication(params.slug);
      const file = bundle.files.find((candidate) => candidate.name === params['*']);
      if (!file) {
        throw missing();
      }
      const body = await readPublicationBytes(
        store,
        {
          bucket,
          key: `publications/${bundle.kind}/${params.slug}/${bundle.revision}/files/${file.name}`,
          bytes: file.bytes,
          sha256: file.sha256,
        },
        transfer.signal,
      );
      const kind = bundle.kind === 'report' ? 'report' : 'definition';
      if ((await pointer(kind, params.slug)).approved.sha256 !== ref.approved.sha256) {
        throw missing();
      }
      return await reply
        .type('application/octet-stream')
        .header('Cache-Control', 'no-store')
        .header(
          'Content-Disposition',
          `attachment; filename="${file.name.split('/').at(-1) ?? 'report'}"`,
        )
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Length', body.length)
        .send(body);
    } finally {
      transfer.close();
    }
  });
};
