import { join, resolve } from 'node:path';
import { ApiError, parseJson } from '@malm/contracts';
import { controllerRuntimeReplySchema, controllerRuntimeRequestSchema } from '@malm/eval-contracts';
import type { ControllerRuntimeRequest } from '@malm/eval-contracts';
import { LinearObservationError } from '../observation.ts';
import { saveControllerFact } from '../state.ts';
import { leaseLive } from './member-lease.ts';
import type { RuntimeMember } from './members.ts';
import { placeControllerTrial } from './placement.ts';
import { stopMember, stopPlacement } from './session.ts';
import type { RuntimeSession } from './session.ts';

type CompletedRequest = Extract<ControllerRuntimeRequest, { event: 'trial_completed' }>;
type StartRequest = Exclude<ControllerRuntimeRequest, CompletedRequest>;

/** The start grant a completion must match: an open grant for this member's pod. */
const matchingStartGrant = (
  { group, compute }: RuntimeSession,
  member: RuntimeMember,
  request: CompletedRequest,
) => {
  if (
    (!group && !compute) ||
    member.completed ||
    member.denied ||
    member.granted?.placement.intent.pod_name !==
      'trial-' + request.harbor_trial_id.replaceAll('-', '')
  ) {
    throw new Error('Runtime completion has no matching start grant.');
  }
  return member.granted;
};

const recordMemberCompletion = async (
  session: RuntimeSession,
  member: RuntimeMember,
  request: CompletedRequest,
) => {
  const { config, group } = session;
  const { scope, root } = member;
  const granted = matchingStartGrant(session, member, request);
  member.completed = true;
  await saveControllerFact(join(root, 'runtime-member-completed.json'), {
    scope,
    harbor_trial_id: request.harbor_trial_id,
    artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
    result: {
      execution_id: scope.execution_id,
      resources: request.resources,
      status: 'completed',
    },
  });
  if (group && session.compute) {
    void stopPlacement(session, member, granted).catch(session.fail);
  }
  return controllerRuntimeReplySchema.parse({
    protocol: 'controller_kubernetes_v1',
    request_id: request.request_id,
    status: 'recorded',
  });
};

const assertOwnedHarborDirectory = (
  session: RuntimeSession,
  { scope }: RuntimeMember,
  request: StartRequest,
) => {
  const native = resolve(request.harbor_directory);
  if (
    native !==
    join(
      session.assignment.assignment.directory,
      'trials',
      scope.trial_id,
      'attempts',
      String(scope.attempt),
      'evidence',
      'harbor',
      `${scope.trial_id}__a${String(scope.attempt)}`,
    )
  ) {
    throw new Error('Runtime placement differs from its owned trial.');
  }
};

/** A refused or cancelled launch is an intentional denial. Its own path records the outcome. */
const deniedPlacement = (member: RuntimeMember, error: unknown) => {
  if (member.cancel.signal.aborted) {
    return null;
  }
  if (error instanceof LinearObservationError) {
    return null;
  }
  if (error instanceof ApiError && error.code === 'ATTEMPT_NOT_STARTABLE') {
    return null;
  }
  throw error;
};

const placeMember = (session: RuntimeSession, member: RuntimeMember, request: StartRequest) => {
  const { config, pool, compute, assignment } = session;
  const signal = AbortSignal.any([session.cancellation.signal, member.cancel.signal]);
  const assertLease = () => {
    leaseLive(session, member);
    signal.throwIfAborted();
  };
  return placeControllerTrial({
    config,
    pool,
    scope: member.scope,
    root: member.root,
    contextId: request.harbor_trial_id,
    environment: {
      ...assignment.placedKubernetes(member.agent),
      resources: assignment.profile.main,
    },
    signal,
    assertLease,
    waitForPlacement: session.waitForPlacement,
    ...(compute ? { compute } : {}),
    work: member.work,
  }).catch((error: unknown) => deniedPlacement(member, error));
};

const startMember = async (
  session: RuntimeSession,
  member: RuntimeMember,
  request: StartRequest,
) => {
  if (member.requested) {
    throw new Error('Unexpected duplicate runtime placement request.');
  }
  member.requested = true;
  assertOwnedHarborDirectory(session, member, request);
  const granted = leaseLive(session, member) ? await placeMember(session, member, request) : null;
  if (granted) {
    member.granted = granted;
    if (!leaseLive(session, member)) {
      stopMember(session, member);
    }
  }
  member.denied = !granted || member.cancel.signal.aborted;
  session.cancellation.signal.throwIfAborted();
  return controllerRuntimeReplySchema.parse({
    protocol: 'controller_kubernetes_v1',
    request_id: request.request_id,
    ...(granted && !member.denied
      ? { status: 'granted', placement: granted.placement }
      : { status: 'denied', reason: 'unavailable' }),
  });
};

const handleRuntimeRequest = async (session: RuntimeSession, line: string) => {
  session.cancellation.signal.throwIfAborted();
  const request = controllerRuntimeRequestSchema.parse(parseJson(line));
  const member = session.members.get(request.trial_id);
  if (!member || member.scope.attempt !== request.attempt) {
    throw new Error('Runtime request differs from its owned attempt.');
  }
  return request.event === 'trial_completed'
    ? recordMemberCompletion(session, member, request)
    : startMember(session, member, request);
};

/** Handle one runtime request line; a failed request fails the whole runtime. */
export const dispatchRuntimeRequest = (session: RuntimeSession, line: string) => {
  const handler = handleRuntimeRequest(session, line);
  session.handlers.add(handler);
  void handler.then(
    () => session.handlers.delete(handler),
    (error: unknown) => {
      session.handlers.delete(handler);
      session.fail(error);
    },
  );
  return handler;
};
