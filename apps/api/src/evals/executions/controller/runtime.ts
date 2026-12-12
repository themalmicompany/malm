import { join } from 'node:path';
import type { Database } from '../../../database/connection.ts';
import { parseJson } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import { controllerAgentActivitySchema, controllerRuntimeGroupSchema } from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { runBoundedChild } from './runtime/child.ts';
import { controllerRuntimeLocation } from './runtime/paths.ts';
import { placeComputeRuntime } from './runtime/compute-placement.ts';
import { stageComputeInputs } from './runtime/compute-inputs.ts';
import { prepareRuntimeAssignment } from './runtime/assignment.ts';
import { initializeRuntimeMembers, primaryRuntimeMember } from './runtime/members.ts';
import { startLeaseHeartbeats } from './runtime/member-lease.ts';
import { dispatchRuntimeRequest } from './runtime/requests.ts';
import { closeRuntimeSession, openRuntimeSession } from './runtime/session.ts';
import type { RuntimeSession } from './runtime/session.ts';
import { settleRuntime } from './runtime/settlement.ts';
import { listenRuntimeSocket } from './runtime/socket.ts';
import { observeControllerAgent } from './telemetry.ts';

export const controllerAttemptDirectory = (
  config: ExecutionControllerConfig,
  scope: Pick<ControllerScope, 'execution_id' | 'trial_id' | 'attempt'>,
) =>
  join(
    config.CONTROLLER_STATE_DIRECTORY,
    'runs',
    scope.execution_id,
    scope.trial_id,
    String(scope.attempt),
  );

const observeAgentActivity = (session: RuntimeSession, line: string) => {
  const event = controllerAgentActivitySchema.parse(parseJson(line));
  const member = [...session.members.values()].find(
    (value) =>
      value.granted?.placement.intent.pod_name ===
      'trial-' + event.harbor_trial_id.replaceAll('-', ''),
  );
  if (member) {
    observeControllerAgent(member.scope, event.phase, event.active);
  }
};

/** Place the shared compute pod when configured, then run the runtime child to its exit. */
const runRuntimeChild = async (
  session: RuntimeSession,
  { unit, runtime, diskMiB }: { unit: string; runtime: string; diskMiB: number },
) => {
  const { config, scope, group, assignment, cancellation } = session;
  const { computeImage, inputs, framed } = assignment;
  if (computeImage) {
    session.compute = await placeComputeRuntime(config, {
      scope,
      ...(group ? { group } : {}),
      image: computeImage,
      diskMiB,
      signal: cancellation.signal,
      waitForPlacement: session.waitForPlacement,
    });
    cancellation.signal.throwIfAborted();
    if (inputs) {
      await stageComputeInputs(
        config,
        { allocation: session.compute, directory: inputs },
        cancellation.signal,
      );
    }
  }
  const { compute } = session;
  return runBoundedChild(
    config,
    {
      unit,
      directory: runtime,
      entry: 'kubernetes.js',
      observe: (line) => {
        observeAgentActivity(session, line);
      },
      invocation: assignment.invocation,
      ...(framed ? { dispatch: (line: string) => dispatchRuntimeRequest(session, line) } : {}),
      ...(compute ? { compute } : {}),
    },
    cancellation.signal,
  );
};

/** A sealed Harbor run shares setup. Placement, credentials and recovery stay per attempt. */
export const runControllerTrials = async ({
  config,
  pool,
  store,
  claims,
  shutdown,
  waitForPlacement,
  stdio,
  launchSecretValues = [],
}: {
  config: ExecutionControllerConfig;
  pool: Database;
  store: ObjectStore;
  claims: { scope: ControllerScope; claimedAt: number }[];
  shutdown: AbortSignal;
  waitForPlacement: (pod: string, signal: AbortSignal) => Promise<void>;
  stdio: boolean;
  launchSecretValues?: string[];
}) => {
  const scopes = claims.map((claim) => claim.scope);
  const scope = scopes[0];
  if (!scope) {
    throw new Error('An owned runtime requires at least one trial.');
  }
  const group = scopes.length > 1 ? controllerRuntimeGroupSchema.parse(scopes) : undefined;
  const { unit, directory: runtime } = controllerRuntimeLocation(
    config.CONTROLLER_STATE_DIRECTORY,
    scope,
    group,
  );
  const members = await initializeRuntimeMembers(
    { config, pool, shutdown, group, launchSecretValues },
    claims.map(({ scope: owned, claimedAt }) => ({
      scope: owned,
      claimedAt,
      root: controllerAttemptDirectory(config, owned),
    })),
  );
  const first = primaryRuntimeMember(members, scope);
  const assignment = await prepareRuntimeAssignment({
    config,
    store,
    shutdown,
    scope,
    group,
    members,
    first,
    unit,
    runtime,
    stdio,
  });
  const session = openRuntimeSession({
    config,
    pool,
    scope,
    group,
    members,
    assignment,
    waitForPlacement,
    shutdown,
  });
  const socket = assignment.framed
    ? undefined
    : await listenRuntimeSocket(session, assignment.socketPath);
  try {
    startLeaseHeartbeats(session);
    session.cancellation.signal.throwIfAborted();
    const diskMiB = first.work.resources.disk_mib * members.size;
    const child = await runRuntimeChild(session, { unit, runtime, diskMiB });
    session.abort();
    await Promise.allSettled(session.handlers);
    await settleRuntime(session, child);
  } finally {
    await closeRuntimeSession(session, socket);
  }
};
