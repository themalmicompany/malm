import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import {
  controllerRuntimeGroupResultSchema,
  controllerRuntimeResultSchema,
} from '@malm/eval-contracts';
import type { ControllerRuntimeResult } from '@malm/eval-contracts';
import { ControllerLaunchSkippedError, controlStrippedText } from '../diagnostics.ts';
import { holdTrialFinalization, markTrialUncertain } from '../ownership-release.ts';
import { saveControllerFact } from '../state.ts';
import { readControllerMemberCompletion } from './completion.ts';
import { revokeComputeTrialAccess } from './compute-access.ts';
import type { RuntimeMember } from './members.ts';
import { stopPlacement } from './session.ts';
import type { RuntimeSession } from './session.ts';

type ChildExit = { code: number | null; stdout: string; stderr: string };
type MemberResult = {
  trial_id: string;
  attempt: number;
  status: ControllerRuntimeResult['status'];
};
type RuntimeOutcome = {
  child: ChildExit;
  outcome: ControllerRuntimeResult | null;
  memberResults: MemberResult[] | undefined;
  redact: (output: string) => string;
};

const assertOwnedOutcome = (
  session: RuntimeSession,
  { child, outcome, memberResults }: Omit<RuntimeOutcome, 'redact'>,
) => {
  const { members, scope } = session;
  if (
    memberResults &&
    (new Set(memberResults.map((trial) => trial.trial_id)).size !== memberResults.length ||
      memberResults.some((trial) => members.get(trial.trial_id)?.scope.attempt !== trial.attempt))
  ) {
    throw new Error('Runtime reported an outcome outside its owned group.');
  }
  if (
    outcome &&
    (outcome.execution_id !== scope.execution_id ||
      (child.code !== 0 && outcome.status === 'completed'))
  ) {
    throw new Error('Runtime outcome differs from its assigned execution or process exit.');
  }
};

/** Nesting too deep to validate is an unparsed outcome, like a schema mismatch; members still settle. */
const decodeRuntimeStdout = (stdout: string): unknown => {
  try {
    return parseJson(stdout.trim() || 'null');
  } catch (error) {
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
};

const readRuntimeOutcome = (session: RuntimeSession, child: ChildExit) => {
  const decoded = decodeRuntimeStdout(child.stdout);
  const grouped = session.group ? controllerRuntimeGroupResultSchema.safeParse(decoded) : null;
  const result = grouped ?? controllerRuntimeResultSchema.safeParse(decoded);
  const outcome = result.success ? result.data : null;
  const memberResults = grouped?.success ? grouped.data.attempts : undefined;
  assertOwnedOutcome(session, { child, outcome, memberResults });
  return { outcome, memberResults };
};

type MemberSettlement = RuntimeOutcome & { ownStatus: MemberResult['status'] | undefined };
type GrantedSettlement = MemberSettlement & { granted: NonNullable<RuntimeMember['granted']> };

const exitConfirms = (
  session: RuntimeSession,
  { code, ownStatus }: { code: number | null; ownStatus: MemberResult['status'] },
) => (session.group ? code === 0 || code === 1 : code === (ownStatus === 'completed' ? 0 : 1));

/** The runtime's own result for this member, when its exit confirms that result. */
const confirmedResult = (
  session: RuntimeSession,
  member: RuntimeMember,
  { outcome, ownStatus, child: { code } }: MemberSettlement,
) => {
  if (!outcome || !ownStatus || session.controlFailure || member.cancel.signal.aborted) {
    return null;
  }
  return exitConfirms(session, { code, ownStatus })
    ? { execution_id: session.scope.execution_id, resources: outcome.resources, status: ownStatus }
    : null;
};

/** A member's completion record, read only when the runtime's own result is not confirmed. */
const memberCompletion = (
  session: RuntimeSession,
  member: RuntimeMember,
  {
    confirmed,
    intent,
  }: { confirmed: boolean; intent: GrantedSettlement['granted']['placement']['intent'] },
) =>
  !confirmed && (session.group || session.compute) && member.completed
    ? readControllerMemberCompletion(member.root, member.scope, intent)
    : null;

const settleGrantedMember = async (
  session: RuntimeSession,
  member: RuntimeMember,
  settled: GrantedSettlement,
) => {
  const { config, pool, scope, compute } = session;
  const { granted } = settled;
  const { placement } = granted;
  const proof = await stopPlacement(session, member, granted);
  if (compute) {
    await revokeComputeTrialAccess(config, compute, placement.identity.name);
  }
  const confirmed = confirmedResult(session, member, settled);
  const completion = await memberCompletion(session, member, {
    confirmed: confirmed !== null,
    intent: placement.intent,
  });
  await saveControllerFact(join(member.root, 'outcome.json'), {
    scope: member.scope,
    result: confirmed ??
      completion?.result ?? { execution_id: scope.execution_id, status: 'unknown' },
    ...(completion ? { member_completion_sha256: completion.sha256 } : {}),
    proof,
    directory: session.assignment.assignment.directory,
  });
  await holdTrialFinalization(pool, member.scope, {
    proof,
    uncertain: !confirmed && !completion,
  });
};

const memberStatus = (
  session: RuntimeSession,
  member: RuntimeMember,
  { outcome, memberResults }: RuntimeOutcome,
) =>
  session.group
    ? memberResults?.find((trial) => trial.trial_id === member.scope.trial_id)?.status
    : outcome?.status;

const settleMember = async (
  session: RuntimeSession,
  member: RuntimeMember,
  outcome: RuntimeOutcome,
) => {
  const { group } = session;
  const { child, redact } = outcome;
  const ownStatus = memberStatus(session, member, outcome);
  await saveControllerFact(join(member.root, 'runtime-exit.json'), {
    scope: member.scope,
    code: child.code,
    stdout: redact(child.stdout),
    stderr: redact(child.stderr),
    ...(group && ownStatus ? { member_status: ownStatus } : {}),
  });
  const { granted } = member;
  if (!granted) {
    if (!member.denied) {
      await markTrialUncertain(session.pool, member.scope);
    }
    return;
  }
  await settleGrantedMember(session, member, { ...outcome, ownStatus, granted });
};

/**
 * A claimed attempt that returns from the runtime without ever requesting a launch has no
 * recorded cause; recovery would otherwise release it as an unexplained abandonment. A denied
 * request, cancellation, preparation hold, observation failure or sibling stop already names its
 * own outcome and must not become a launch failure. Name only the never-requested attempts of a
 * runtime where no member reported an intentional denial.
 */
const assertLaunchRequested = (members: RuntimeMember[], { code, stderr }: ChildExit) => {
  const intentionalDenial = members.some((member) => member.denied);
  const skipped = intentionalDenial
    ? []
    : members.filter((member) => !member.granted && !member.requested);
  if (skipped.length === 0) {
    return;
  }
  const harborFailure =
    code === 0
      ? undefined
      : stderr
          .split(/\r?\n/u)
          .map((line) => controlStrippedText(line))
          .findLast((line) => line.startsWith('runtime job exited '));
  throw new ControllerLaunchSkippedError(
    skipped.map((member) => member.scope),
    'The runtime finished without launching ' +
      (skipped.length === 1 ? 'the claimed attempt' : 'one or more claimed attempts') +
      ': no launch was requested' +
      (harborFailure ? ': ' + harborFailure.slice(0, 256) : '') +
      '.',
  );
};

/** Journal every member's exit and outcome, then surface the runtime's first failure. */
export const settleRuntime = async (session: RuntimeSession, child: ChildExit) => {
  const members = [...session.members.values()];
  const secrets = members.flatMap((member) => [member.model.nonce, ...member.targets.secrets]);
  const redact = (output: string) =>
    secrets.reduce((text, secret) => text.replaceAll(secret, '[REDACTED]'), output);
  const { outcome, memberResults } = readRuntimeOutcome(session, child);
  const settlements = await Promise.allSettled(
    members.map((member) =>
      settleMember(session, member, { child, outcome, memberResults, redact }),
    ),
  );
  if (settlements.some((settlement) => settlement.status === 'rejected')) {
    throw new Error('One or more original runtime members require recovery.');
  }
  if (session.controlFailure) {
    throw session.controlFailure;
  }
  assertLaunchRequested(members, child);
};
