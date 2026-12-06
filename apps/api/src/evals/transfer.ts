import type { FastifyRequest, FastifyReply } from 'fastify';

export const requestTransferSignal = (
  request: FastifyRequest,
  reply: FastifyReply,
): { signal: AbortSignal; close: () => void } => {
  const controller = new AbortController();
  const disconnected = () => {
    if (!reply.raw.writableFinished) {
      controller.abort();
    }
  };
  request.raw.once('aborted', disconnected);
  reply.raw.once('close', disconnected);
  if ((request.raw.destroyed && !request.raw.complete) || reply.raw.destroyed) {
    disconnected();
  }
  return {
    signal: controller.signal,
    close: () => {
      controller.abort();
      request.raw.off('aborted', disconnected);
      reply.raw.off('close', disconnected);
    },
  };
};
