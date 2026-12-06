import type { FastifyReply } from 'fastify';
import type { Readable } from 'node:stream';

export const sendArtifactAttachment = (
  reply: FastifyReply,
  artifact: { index: number; bytes: number; sha256: string },
  body: Readable,
) =>
  reply
    .type('application/octet-stream')
    .header('Content-Length', artifact.bytes)
    .header('X-Content-SHA256', artifact.sha256)
    .header('Content-Disposition', `attachment; filename="artifact-${String(artifact.index)}"`)
    .header('Cache-Control', 'private, no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .header('Content-Security-Policy', "default-src 'none'; sandbox")
    .send(body);
