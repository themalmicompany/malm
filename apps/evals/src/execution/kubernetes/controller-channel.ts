import { createConnection } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { Writable } from 'node:stream';
import { v4 as randomUUID } from 'uuid';
import {
  controllerRuntimeReplySchema,
  controllerTrialStartSchema,
  controllerTrialCompletedSchema,
} from '@malm/eval-contracts';
import type {
  ControllerRuntimeRequest,
  ControllerRuntimeReply,
  ControllerScope,
  TrialRecord,
} from '@malm/eval-contracts';
import type { JsonValue } from '@malm/contracts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { trialStartedSchema } from '../harbor/schemas/trial-lifecycle-event.schema.ts';

export const connectController = async (path: string, cancellation: AbortController) => {
  const socket = createConnection(path);
  socket.on('error', () => {
    cancellation.abort();
  });
  await once(socket, 'connect');
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  return {
    replies: lines[Symbol.asyncIterator](),
    output: socket,
    close: () => {
      lines.close();
      socket.destroy();
    },
  };
};

/** Disconnect aborts work rather than replaying a grant. */
export const controllerChannel = (
  transport: {
    replies: AsyncIterator<string>;
    output: Writable;
    close: () => void;
    requestPrefix?: string;
  },
  cancellation: AbortController,
  scopes: readonly ControllerScope[],
) => {
  const scopeByTrial = new Map(scopes.map((scope) => [scope.trial_id, scope]));
  const lifecycle = { closing: false };
  const pending = new Map<
    string,
    { resolve: (value: ControllerRuntimeReply) => void; reject: (error: Error) => void }
  >();
  const abort = () => {
    transport.close();
  };
  cancellation.signal.addEventListener('abort', abort, { once: true });
  if (cancellation.signal.aborted) {
    abort();
  }
  const consume = (async () => {
    for (
      let next = await transport.replies.next();
      !next.done;
      next = await transport.replies.next()
    ) {
      const line = next.value;
      if (Buffer.byteLength(line) > 65536) {
        throw new Error('Controller reply exceeds its allowance.');
      }
      const reply = controllerRuntimeReplySchema.parse(JSON.parse(line));
      const waiter = pending.get(reply.request_id);
      if (!waiter) {
        throw new Error('Controller reply has no matching runtime request.');
      }
      pending.delete(reply.request_id);
      waiter.resolve(reply);
    }
    if (!lifecycle.closing) {
      throw new Error('Controller channel closed; retain uncertain work.');
    }
  })().catch(() => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error('Controller channel failed; launch was not acknowledged.'));
    }
    pending.clear();
    if (!lifecycle.closing) {
      cancellation.abort();
    }
    transport.close();
  });
  const send = (request: ControllerRuntimeRequest) =>
    new Promise<ControllerRuntimeReply>((resolve, reject) => {
      if (transport.output.destroyed || cancellation.signal.aborted) {
        reject(new Error('Controller channel is unavailable.'));
        return;
      }
      pending.set(request.request_id, { resolve, reject });
      transport.output.write(
        (transport.requestPrefix ?? '') + JSON.stringify(request) + '\n',
        (error) => {
          if (error) {
            pending.delete(request.request_id);
            reject(error);
          }
        },
      );
    });
  return {
    start: (value: JsonValue) => {
      const event = trialStartedSchema.parse(value);
      const scope = scopeByTrial.get(event.trial_id);
      if (!scope || event.attempt !== scope.attempt) {
        throw new Error('Runtime requested a trial outside its controller scope.');
      }
      const request = controllerTrialStartSchema.parse({
        protocol: 'controller_kubernetes_v1',
        request_id: randomUUID(),
        event: 'trial_start',
        trial_id: event.trial_id,
        attempt: event.attempt,
        harbor_trial_id: event.harbor_trial_id,
        harbor_directory: event.harbor_directory,
      });
      return send(request).then((reply) => {
        if (reply.status === 'denied') {
          return null;
        }
        if (reply.status !== 'granted') {
          throw new Error('Controller did not reply to the placement request.');
        }
        const { placement } = reply;
        if (
          canonicalJson(toJsonValue(placement.scope)).hash !==
            canonicalJson(toJsonValue(scope)).hash ||
          placement.intent.pod_name !== `trial-${event.harbor_trial_id.replaceAll('-', '')}`
        ) {
          throw new Error('Controller granted a different attempt or runtime.');
        }
        return placement;
      });
    },
    complete: async (
      trial: TrialRecord,
      resources: Extract<ControllerRuntimeRequest, { event: 'trial_completed' }>['resources'],
    ) => {
      if (scopeByTrial.get(trial.trial_id)?.attempt !== trial.attempt) {
        throw new Error('Runtime completed a trial outside its controller scope.');
      }
      const reply = await send(
        controllerTrialCompletedSchema.parse({
          protocol: 'controller_kubernetes_v1',
          request_id: randomUUID(),
          event: 'trial_completed',
          trial_id: trial.trial_id,
          attempt: trial.attempt,
          harbor_trial_id: trial.harbor_trial_id,
          resources,
        }),
      );
      if (reply.status !== 'recorded') {
        throw new Error('Controller did not record the completed trial.');
      }
    },
    close: async () => {
      lifecycle.closing = true;
      cancellation.signal.removeEventListener('abort', abort);
      transport.close();
      await consume;
    },
  };
};
