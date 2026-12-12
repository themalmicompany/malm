import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import type { Database } from '../../../../database/connection.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import { agentPlan, evalAgentCredentialEnv } from '@malm/eval-contracts';
import type { ControllerScope, EvalAgent, kubernetesStopProofSchema } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { rehearsalModelFixture } from '../config.schema.ts';
import { controllerTrialLeaseMs } from '../lease.ts';
import { controllerModelCredential, groupedRehearsalNonce } from '../model.ts';
import { controllerTargetCredentials } from '../credentials.ts';
import { readControllerWork } from '../work.ts';
import { executionPlans } from '../work.schema.ts';
import type { placeControllerTrial } from './placement.ts';

// Head start for requesting a stop. Kubernetes may take longer to confirm termination.
const leaseStopLeadMs = 10_000;

/** The local stop deadline for a lease the database wrote at or after `since`. */
export const memberLeaseDeadline = (since: number) =>
  since + controllerTrialLeaseMs - leaseStopLeadMs;

type MemberWork = Awaited<ReturnType<typeof readControllerWork>>;

/** One claimed attempt in a runtime: its frozen work, credentials and live launch state. */
export type RuntimeMember = {
  scope: ControllerScope;
  root: string;
  work: MemberWork;
  agent: EvalAgent;
  targets: Awaited<ReturnType<typeof controllerTargetCredentials>>;
  model: Awaited<ReturnType<typeof controllerModelCredential>>;
  modelName: string;
  credential: string;
  cancel: AbortController;
  requested: boolean;
  denied: boolean;
  completed?: boolean;
  granted?: Awaited<ReturnType<typeof placeControllerTrial>>;
  stopping?: Promise<z.infer<typeof kubernetesStopProofSchema>>;
  leaseDeadline: number;
  leaseTimer?: ReturnType<typeof setTimeout>;
};

type MemberSetup = {
  config: ExecutionControllerConfig;
  pool: Database;
  shutdown: AbortSignal;
  group: ControllerScope[] | undefined;
  launchSecretValues: string[];
};

/** A claimed attempt and its attempt directory. */
type Claim = { scope: ControllerScope; claimedAt: number; root: string };

const readMemberWork = async (setup: MemberSetup, owned: ControllerScope, root: string) => {
  await mkdir(join(root, 'control'), { mode: 0o750, recursive: true });
  await chmod(join(root, 'control'), 0o700);
  const work = await readControllerWork(setup.pool, owned);
  if (
    (work.plan_auth === true || work.chatgpt_plan === true) &&
    setup.config.LOCAL_PLAN_SECRETS !== '1'
  ) {
    throw new ApiError(
      409,
      'TRIAL_PLAN_UNSUPPORTED',
      'This controller does not allow plan Secrets; start the local server with malm server up or connect an API key.',
    );
  }
  const agent = work.config.agents[work.attempt.coding_agent_index];
  if (!agent) {
    throw new Error('Controller selected an unavailable agent.');
  }
  return { work, agent };
};

const memberCredentials = async (
  setup: MemberSetup,
  owned: ControllerScope,
  { root, work, agent }: { root: string; work: MemberWork; agent: EvalAgent },
) => {
  const { config, pool, group, launchSecretValues } = setup;
  const targets = await controllerTargetCredentials(config, {
    pool,
    scope: owned,
    evaluation: work.config,
    directory: root,
    signal: setup.shutdown,
  });
  // The failure recorder must be able to redact what this attempt resolved.
  launchSecretValues.push(...targets.secrets);
  const model = await controllerModelCredential({
    config,
    pool,
    owner: {
      ...owned,
      purpose: 'task',
      credential_policy: targets.policy.map(({ reference, revision, purpose, destination }) => ({
        reference,
        revision,
        purpose,
        destination,
      })),
    },
    agent,
    directory: root,
    existingOnly: false,
    planAuth: executionPlans(work).some((plan) => plan === agentPlan(agent)),
  });
  if (group && rehearsalModelFixture(config)) {
    model.nonce = groupedRehearsalNonce(model.nonce, owned);
  }
  launchSecretValues.push(model.nonce);
  return { targets, model };
};

const initializeMember = async (
  setup: MemberSetup,
  { scope: owned, claimedAt, root }: Claim,
  index: number,
) => {
  const { work, agent } = await readMemberWork(setup, owned, root);
  const { targets, model } = await memberCredentials(setup, owned, { root, work, agent });
  const member: RuntimeMember = {
    scope: owned,
    root,
    work,
    agent,
    targets,
    model,
    modelName: evalAgentCredentialEnv(agent),
    credential: setup.group ? 'TRIAL_MODEL_KEY_' + String(index + 1) : 'TRIAL_MODEL_KEY',
    cancel: new AbortController(),
    requested: false,
    denied: false,
    leaseDeadline: memberLeaseDeadline(claimedAt),
  };
  return [owned.trial_id, member] as const;
};

/** Resolve every claim's work and credentials; the first failure, in claim order, fails all. */
export const initializeRuntimeMembers = async (setup: MemberSetup, claims: Claim[]) => {
  const initialized = await Promise.allSettled(
    claims.map((claim, index) => initializeMember(setup, claim, index)),
  );
  return new Map(
    initialized.map((result) => {
      if (result.status === 'rejected') {
        throw result.reason;
      }
      return result.value;
    }),
  );
};

const sharedFingerprint = (member: RuntimeMember) => {
  const { evaluation_id, input_manifest, prepared_image, config, candidate, resources } =
    member.work;
  const { environment, candidate_env, secrets, policy, egress } = member.targets;
  return canonicalJson(
    toJsonValue({
      work: {
        evaluation_id,
        input_manifest,
        prepared_image,
        config,
        candidate,
        resources,
        plan_auth: member.work.plan_auth,
      },
      targets: { environment, candidate_env, secrets, policy, egress },
      network: member.model.network,
    }),
  ).hash;
};

/** The primary member, once every member shares its frozen work and target permissions. */
export const primaryRuntimeMember = (
  members: Map<string, RuntimeMember>,
  scope: ControllerScope,
) => {
  const first = members.get(scope.trial_id);
  if (!first) {
    throw new Error('The primary trial is missing from the initialized runtime.');
  }
  const fingerprint = sharedFingerprint(first);
  if ([...members.values()].some((member) => sharedFingerprint(member) !== fingerprint)) {
    throw new Error('Shared runtime members differ in their frozen work or target permissions.');
  }
  return first;
};
