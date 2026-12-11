import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ObjectStore } from '@malm/object-storage';
import {
  agentPlan,
  assignedExecutionSchema,
  controllerComputeWorkspace,
  controllerRuntimeInvocationSchema,
  createTaskEnforcement,
} from '@malm/eval-contracts';
import type { ControllerScope, EvalAgent, ExecutionPlan } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { computeNamespace, rehearsalModelFixture } from '../config.schema.ts';
import { controllerChildKubeconfig } from '../control.ts';
import { copyControllerInputs } from '../preparation/inputs.ts';
import { reclaimDirectoryFromRuntime } from '../runtime-directory.ts';
import { saveControllerFact } from '../state.ts';
import { computeName } from './compute-placement.ts';
import { executionPlans } from '../work.schema.ts';
import type { RuntimeMember } from './members.ts';

/** One runtime's shared inputs: its members, the primary attempt and where the runtime lives. */
export type RuntimePlan = {
  config: ExecutionControllerConfig;
  store: ObjectStore;
  shutdown: AbortSignal;
  scope: ControllerScope;
  group: ControllerScope[] | undefined;
  members: Map<string, RuntimeMember>;
  first: RuntimeMember;
  unit: string;
  runtime: string;
  stdio: boolean;
};

const runtimeKubernetes = ({ config, first, scope }: RuntimePlan) => {
  const { work, targets, model } = first;
  const unplanned = {
    kubeconfig: controllerChildKubeconfig(config),
    namespace: computeNamespace(config),
    image: work.candidate.runtime.image,
    disk_mib: work.resources.disk_mib,
    controller_managed: true,
    allow_fixture: rehearsalModelFixture(config),
    ...(work.config.settings.network ? { network: work.config.settings.network } : {}),
    apparmor: config.CONTROLLER_TRIAL_APPARMOR,
    ...model.network,
    ...(targets.candidate_env.length ? { candidate_env: targets.candidate_env } : {}),
    ...(targets.egress.length ? { egress: targets.egress } : {}),
  };
  const plans = executionPlans(work);
  const withPlans = (placed: ExecutionPlan[]) =>
    placed.length > 0
      ? {
          ...unplanned,
          plan_auth: { execution_id: scope.execution_id, org_id: scope.org_id, plans: placed },
        }
      : unplanned;
  const kubernetes = withPlans(plans);
  // Each plan's credential is mounted only on its own agent's pods; Harbor expects every other pod without it.
  const placedKubernetes = (agent: EvalAgent) =>
    withPlans(plans.filter((plan) => plan === agentPlan(agent)));
  return { kubernetes, placedKubernetes };
};

const runtimeEnvironment = ({ first, members, group }: RuntimePlan) => {
  const environment = { ...first.targets.environment };
  const reserved = new Set([...members.values()].map((member) => member.credential));
  for (const member of members.values()) {
    const configured = first.work.config.env?.[member.modelName];
    if (configured && configured.kind === 'env') {
      if (group && reserved.has(configured.from_env)) {
        throw new Error('Model reference collides with a reserved runtime credential.');
      }
      environment[configured.from_env] = member.model.nonce;
    }
    environment[member.modelName] = member.model.nonce;
  }
  for (const member of members.values()) {
    environment[member.credential] = member.model.nonce;
  }
  return environment;
};

const runtimeInputs = ({ config, store, shutdown, scope, first, runtime }: RuntimePlan) => {
  const { work } = first;
  if (work.prepared_image) {
    return copyControllerInputs(
      store,
      config.S3_BUCKET,
      {
        org_id: scope.org_id,
        evaluation_id: work.evaluation_id,
        execution_id: scope.execution_id,
      },
      work.input_manifest,
      runtime,
      shutdown,
    );
  }
  return config.CONTROLLER_REHEARSAL === '1' ? config.CONTROLLER_REHEARSAL_INPUTS : undefined;
};

const runtimeInvocation = (
  plan: RuntimePlan,
  assignment: ReturnType<typeof assignedExecutionSchema.parse>,
  framed: boolean,
) => {
  const { config, unit, scope, group } = plan;
  const socketPath = join(
    config.CONTROLLER_STATE_DIRECTORY,
    'sockets',
    unit.slice('malm-kube-'.length, 'malm-kube-'.length + 24) + '.sock',
  );
  const invocation = controllerRuntimeInvocationSchema.parse({
    protocol: 'controller_kubernetes_v1',
    assignment,
    scope,
    ...(group ? { runtime_group: group } : {}),
    ...(framed ? {} : { socket_path: socketPath }),
  });
  return { socketPath, invocation };
};

const journalRuntimeRequest = async (plan: RuntimePlan, computeRuntimeName: string | undefined) => {
  const { config, members, unit, runtime, group } = plan;
  for (const member of members.values()) {
    await saveControllerFact(join(member.root, 'runtime-requested.json'), {
      scope: member.scope,
      unit,
      artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
      runtime_directory: runtime,
      ...(group ? { runtime_group: group } : {}),
      placement_protocol: 'journal_before_create_v1',
      ...(computeRuntimeName ? { compute_name: computeRuntimeName } : {}),
    });
  }
};

/** Stage the shared runtime directory, build its assignment and journal the request per member. */
export const prepareRuntimeAssignment = async (plan: RuntimePlan) => {
  const { config, scope, group, members, first, runtime, stdio } = plan;
  const { work } = first;
  await mkdir(runtime, { recursive: true, mode: 0o750 });
  // A crashed attempt may have handed the runtime root over already; the input
  // copy writes inside it, so take it back first.
  await reclaimDirectoryFromRuntime(runtime);
  // The accepted profile applies to each agent pod separately in Kubernetes.
  const profile = {
    ...createTaskEnforcement({ ...work.resources, concurrency: 1 }),
    effective_concurrency: members.size,
  };
  const { kubernetes, placedKubernetes } = runtimeKubernetes(plan);
  const environment = runtimeEnvironment(plan);
  const computeImage = config.CONTROLLER_COMPUTE_IMAGE;
  const computeRuntimeName = computeImage ? computeName(config, scope, group) : undefined;
  const framed = stdio || Boolean(computeImage);
  const inputs = await runtimeInputs(plan);
  const assignment = assignedExecutionSchema.parse({
    execution_id: scope.execution_id,
    directory: join(computeImage ? controllerComputeWorkspace : runtime, 'run'),
    input_directory: inputs && computeImage ? join(controllerComputeWorkspace, 'inputs') : inputs,
    config: work.config,
    candidate: work.candidate,
    attempts: [...members.values()].map((member) => member.work.attempt),
    task_enforcement: profile,
    kubernetes,
    environment,
    model_credentials: [...members.values()].map((member) => ({
      trial_id: member.scope.trial_id,
      attempt: member.scope.attempt,
      credential_env: member.credential,
      base_url: member.model.base_url,
    })),
  });
  const { socketPath, invocation } = runtimeInvocation(plan, assignment, framed);
  await journalRuntimeRequest(plan, computeRuntimeName);
  return {
    profile,
    placedKubernetes,
    computeImage,
    framed,
    inputs,
    assignment,
    socketPath,
    invocation,
  };
};

export type RuntimeAssignment = Awaited<ReturnType<typeof prepareRuntimeAssignment>>;
