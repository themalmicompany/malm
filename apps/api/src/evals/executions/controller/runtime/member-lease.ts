import { setTimeout as delay } from 'node:timers/promises';
import { errorCode } from '@malm/os-compat';
import { ApiError } from '@malm/contracts';
import { renewTrialLease } from '../ownership.ts';
import { memberLeaseDeadline } from './members.ts';
import type { RuntimeMember } from './members.ts';
import { stopMember } from './session.ts';
import type { RuntimeSession } from './session.ts';

const leaseRenewalTickMs = 10_000;

/** Keep failure logs actionable without echoing driver messages that may carry credentials. */
const leaseFailureDetail = (error: unknown) => {
  if (error instanceof ApiError) {
    return { code: error.code };
  }
  const code = errorCode(error);
  return code ? { code } : {};
};

/** Whether the member may keep running; an expired running claim is stopped here. */
export const leaseLive = (session: RuntimeSession, member: RuntimeMember) => {
  if (member.cancel.signal.aborted || session.cancellation.signal.aborted) {
    return false;
  }
  if (!member.completed && performance.now() >= member.leaseDeadline) {
    stopMember(session, member);
    return false;
  }
  return true;
};

const armLeaseTimer = (session: RuntimeSession, member: RuntimeMember) => {
  clearTimeout(member.leaseTimer);
  if (leaseLive(session, member) && !member.completed) {
    member.leaseTimer = setTimeout(
      () => {
        armLeaseTimer(session, member);
      },
      Math.ceil(member.leaseDeadline - performance.now()),
    );
  }
};

/** One renewal: its start time when answered, `retry` after a transient failure, `end` once the lease is gone. */
const renewMemberLease = async (session: RuntimeSession, member: RuntimeMember) => {
  const attempted = performance.now();
  try {
    return { renewed: await renewTrialLease(session.pool, member.scope), attempted };
  } catch (error) {
    if (!leaseLive(session, member)) {
      return 'end';
    }
    // An ApiError (such as TRIAL_SCOPE_STALE) is a definite refusal. Anything else is
    // transient: keep the siblings and retry next tick only while the lease can still be live.
    const refused = error instanceof ApiError;
    console.error(
      JSON.stringify({
        event: refused ? 'controller_trial_lease_refused' : 'controller_trial_lease_renewal_failed',
        trial_id: member.scope.trial_id,
        attempt: member.scope.attempt,
        ...leaseFailureDetail(error),
      }),
    );
    return refused ? { renewed: false, attempted } : 'retry';
  }
};

/** Apply an answered renewal; returns whether the heartbeat continues. */
const applyRenewal = (
  session: RuntimeSession,
  member: RuntimeMember,
  { renewed, attempted }: { renewed: boolean; attempted: number },
) => {
  if (!leaseLive(session, member)) {
    return false;
  }
  if (renewed) {
    // The database writes the lease after this call begins. A late reply cannot extend it locally.
    member.leaseDeadline = memberLeaseDeadline(attempted);
    armLeaseTimer(session, member);
  } else if (!member.completed) {
    stopMember(session, member);
    return false;
  }
  return true;
};

const heartbeatMember = async (session: RuntimeSession, member: RuntimeMember) => {
  const signal = AbortSignal.any([session.cancellation.signal, member.cancel.signal]);
  while (!member.denied && leaseLive(session, member)) {
    const renewal = await renewMemberLease(session, member);
    if (renewal === 'end' || (renewal !== 'retry' && !applyRenewal(session, member, renewal))) {
      return;
    }
    await delay(leaseRenewalTickMs, undefined, { signal });
  }
};

/** Arm each member's claim deadline and keep renewing its lease in the background. */
export const startLeaseHeartbeats = (session: RuntimeSession) => {
  for (const member of session.members.values()) {
    armLeaseTimer(session, member);
    // A pending database call must not delay cleanup. Its eventual result checks cancellation.
    void heartbeatMember(session, member).catch((error: unknown) => {
      if (!session.cancellation.signal.aborted && !member.cancel.signal.aborted) {
        session.fail(error);
      }
    });
  }
};
