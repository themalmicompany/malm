import type { Server, Socket } from 'node:net';
import type { Database } from '../../../../database/connection.ts';
import { kubernetesStopProofSchema } from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { kubernetesControl } from '../control.ts';
import { measureControllerPhase, observeControllerAgent } from '../telemetry.ts';
import type { RuntimeAssignment } from './assignment.ts';
import type { ComputeAllocation } from './compute.schema.ts';
import type { RuntimeMember } from './members.ts';

/** The live coordination state one runtime's request handlers, leases and settlement share. */
export type RuntimeSession = {
  config: ExecutionControllerConfig;
  pool: Database;
  scope: ControllerScope;
  group: ControllerScope[] | undefined;
  members: Map<string, RuntimeMember>;
  assignment: RuntimeAssignment;
  waitForPlacement: (pod: string, signal: AbortSignal) => Promise<void>;
  shutdown: AbortSignal;
  cancellation: AbortController;
  abort: () => void;
  fail: (error: unknown) => void;
  controlFailure?: Error;
  compute?: ComputeAllocation;
  handlers: Set<Promise<unknown>>;
};

/** Start coordination: shutdown cancels the runtime, and the first failure is kept. */
export const openRuntimeSession = (
  context: Pick<
    RuntimeSession,
    | 'config'
    | 'pool'
    | 'scope'
    | 'group'
    | 'members'
    | 'assignment'
    | 'waitForPlacement'
    | 'shutdown'
  >,
) => {
  const cancellation = new AbortController();
  const abort = () => {
    cancellation.abort();
  };
  const session: RuntimeSession = {
    ...context,
    cancellation,
    abort,
    fail: (error) => {
      session.controlFailure ??=
        error instanceof Error ? error : new Error('Runtime coordination failed.');
      abort();
    },
    handlers: new Set(),
  };
  context.shutdown.addEventListener('abort', abort, { once: true });
  if (context.shutdown.aborted) {
    abort();
  }
  return session;
};

export const stopPlacement = (
  session: RuntimeSession,
  member: RuntimeMember,
  granted: NonNullable<RuntimeMember['granted']>,
) => {
  member.stopping ??= measureControllerPhase(
    'stop',
    () =>
      kubernetesControl(session.config, {
        ...granted.operation,
        operation: 'stop',
        identity: granted.placement.identity,
      }).then((proof) => kubernetesStopProofSchema.parse(proof)),
    member.scope,
  );
  return member.stopping;
};

export const stopMember = (session: RuntimeSession, member: RuntimeMember) => {
  member.cancel.abort();
  if (!session.group) {
    session.abort();
  }
  if (member.granted) {
    // Settlement awaits the same stop proof and retains the attempt on failure.
    void stopPlacement(session, member, member.granted).catch(() => {});
  }
};

/** The runtime's request socket, when the child does not frame requests over stdio. */
export type RuntimeSocket = { server: Server; sockets: Set<Socket> };

/** Release timers, listeners, sockets and pending work, whether the runtime settled or failed. */
export const closeRuntimeSession = async (
  session: RuntimeSession,
  socket: RuntimeSocket | undefined,
) => {
  const members = [...session.members.values()];
  for (const member of members) {
    clearTimeout(member.leaseTimer);
    observeControllerAgent(member.scope, 'task', false);
  }
  session.abort();
  session.shutdown.removeEventListener('abort', session.abort);
  for (const open of socket?.sockets ?? []) {
    open.destroy();
  }
  await Promise.allSettled([
    ...session.handlers,
    ...members.flatMap((member) => (member.stopping ? [member.stopping] : [])),
  ]);
  if (socket) {
    await new Promise<void>((resolve) => {
      socket.server.close(() => {
        resolve();
      });
    });
  }
};
