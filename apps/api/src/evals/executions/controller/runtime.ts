import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { chmod, chown, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Database } from '../../../database/connection.ts';
import { errorCode } from '@malm/os-compat';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  controllerAgentActivitySchema,
  assignedExecutionSchema,
  controllerComputeWorkspace,
  controllerRuntimeGroupResultSchema,
  controllerRuntimeGroupSchema,
  controllerRuntimeInvocationSchema,
  controllerRuntimeReplySchema,
  controllerRuntimeResultSchema,
  controllerRuntimeRequestSchema,
  createTaskEnforcement,
  evalAgentCredentialEnv,
  kubernetesStopProofSchema,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { holdTrialFinalization, markTrialUncertain, renewTrialLease } from './ownership.ts';
import { controllerTrialLeaseMs } from './lease.ts';
import { readControllerWork } from './work.ts';
import { controllerChildKubeconfig, kubernetesControl } from './control.ts';
import { runBoundedChild } from './runtime/child.ts';
import { saveControllerFact } from './state.ts';
import { computeNamespace, rehearsalModelFixture } from './config.schema.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { copyControllerInputs } from './preparation/inputs.ts';
import { controllerModelCredential, groupedRehearsalNonce } from './model.ts';
import { controllerTargetCredentials } from './credentials.ts';
import { placeControllerTrial } from './runtime/placement.ts';
import { controllerRuntimeLocation } from './runtime/paths.ts';
import { readControllerMemberCompletion } from './runtime/completion.ts';
import { computeName, placeComputeRuntime } from './runtime/compute-placement.ts';
import { stageComputeInputs } from './runtime/compute-inputs.ts';
import { revokeComputeTrialAccess } from './runtime/compute-access.ts';
import type { ComputeAllocation } from './runtime/compute.schema.ts';
import { measureControllerPhase, observeControllerAgent } from './telemetry.ts';
import { ControllerLaunchSkippedError, controlStrippedText } from './diagnostics.ts';
import { LinearObservationError } from './observation.ts';
import { reclaimDirectoryFromRuntime } from './runtime-directory.ts';

const leaseRenewalTickMs = 10_000;
// Head start for requesting a stop. Kubernetes may take longer to confirm termination.
const leaseStopLeadMs = 10_000;

/** Keep failure logs actionable without echoing driver messages that may carry credentials. */
const leaseFailureDetail = (error: unknown) => {
  if (error instanceof ApiError) {
    return { code: error.code };
  }
  const code = errorCode(error);
  return code ? { code } : {};
};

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

/** A sealed Harbor run shares setup. Placement, credentials and recovery stay per attempt. */
export const runControllerTrials = async (
  config: ExecutionControllerConfig,
  pool: Database,
  store: ObjectStore,
  claims: { scope: ControllerScope; claimedAt: number }[],
  shutdown: AbortSignal,
  waitForPlacement: (pod: string, signal: AbortSignal) => Promise<void>,
  stdio: boolean,
  launchSecretValues: string[] = [],
) => {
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
  const initialized = await Promise.allSettled(
    claims.map(async ({ scope: owned, claimedAt }, index) => {
      const root = controllerAttemptDirectory(config, owned);
      await mkdir(join(root, 'control'), { mode: 0o750, recursive: true });
      await chmod(join(root, 'control'), 0o700);
      const work = await readControllerWork(pool, owned);
      if (work.plan_auth === true && config.LOCAL_PLAN_SECRETS !== '1') {
        throw new ApiError(
          409,
          'TRIAL_PLAN_UNSUPPORTED',
          'This controller does not allow Claude plan Secrets; start the local server with malm server up or connect an API key.',
        );
      }
      const agent = work.config.agents[work.attempt.coding_agent_index];
      if (!agent) {
        throw new Error('Controller selected an unavailable agent.');
      }
      const targets = await controllerTargetCredentials(
        config,
        pool,
        owned,
        work.config,
        root,
        shutdown,
      );
      // The failure recorder must be able to redact what this attempt resolved.
      launchSecretValues.push(...targets.secrets);
      const model = await controllerModelCredential(
        config,
        pool,
        {
          ...owned,
          purpose: 'task',
          credential_policy: targets.policy.map(
            ({ reference, revision, purpose, destination }) => ({
              reference,
              revision,
              purpose,
              destination,
            }),
          ),
        },
        agent,
        root,
        false,
        work.plan_auth === true,
      );
      if (group && rehearsalModelFixture(config)) {
        model.nonce = groupedRehearsalNonce(model.nonce, owned);
      }
      launchSecretValues.push(model.nonce);
      const member: {
        scope: ControllerScope;
        root: string;
        work: typeof work;
        targets: typeof targets;
        model: typeof model;
        modelName: string;
        credential: string;
        cancel: AbortController;
        requested: boolean;
        denied: boolean;
        completed?: boolean;
        granted?: Awaited<ReturnType<typeof placeControllerTrial>>;
        stopping?: Promise<ReturnType<typeof kubernetesStopProofSchema.parse>>;
        leaseDeadline: number;
        leaseTimer?: ReturnType<typeof setTimeout>;
      } = {
        scope: owned,
        root,
        work,
        targets,
        model,
        modelName: evalAgentCredentialEnv(agent),
        credential: group ? 'TRIAL_MODEL_KEY_' + String(index + 1) : 'TRIAL_MODEL_KEY',
        cancel: new AbortController(),
        requested: false,
        denied: false,
        leaseDeadline: claimedAt + controllerTrialLeaseMs - leaseStopLeadMs,
      };
      return [owned.trial_id, member] as const;
    }),
  );
  const members = new Map(
    initialized.map((result) => {
      if (result.status === 'rejected') {
        throw result.reason;
      }
      return result.value;
    }),
  );
  const first = members.get(scope.trial_id);
  if (!first) {
    throw new Error('The primary trial is missing from the initialized runtime.');
  }
  const { work, targets, model } = first;
  const shared = (member: typeof first) => {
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
  const fingerprint = shared(first);
  if ([...members.values()].some((member) => shared(member) !== fingerprint)) {
    throw new Error('Shared runtime members differ in their frozen work or target permissions.');
  }
  await mkdir(runtime, { recursive: true, mode: 0o750 });
  // A crashed attempt may have handed the runtime root over already; the input
  // copy writes inside it, so take it back first.
  await reclaimDirectoryFromRuntime(runtime);
  // The accepted profile applies to each agent pod separately in Kubernetes.
  const profile = {
    ...createTaskEnforcement({ ...work.resources, concurrency: 1 }),
    effective_concurrency: members.size,
  };
  const planAuth = work.plan_auth === true;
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
  const kubernetes = planAuth
    ? { ...unplanned, plan_auth: { execution_id: scope.execution_id, org_id: scope.org_id } }
    : unplanned;
  // The plan Secret is mounted only on Claude Code pods; Harbor expects every other pod without it.
  const placedKubernetes = (member: typeof work) =>
    member.config.agents[member.attempt.coding_agent_index]?.kind === 'claude'
      ? kubernetes
      : unplanned;
  const environment = { ...targets.environment };
  const reserved = new Set([...members.values()].map((member) => member.credential));
  for (const member of members.values()) {
    const configured = work.config.env?.[member.modelName];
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
  const computeImage = config.CONTROLLER_COMPUTE_IMAGE;
  const computeRuntimeName = computeImage ? computeName(config, scope, group) : undefined;
  const framed = stdio || Boolean(computeImage);
  const inputs = work.prepared_image
    ? await copyControllerInputs(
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
      )
    : config.CONTROLLER_REHEARSAL === '1'
      ? config.CONTROLLER_REHEARSAL_INPUTS
      : undefined;
  let compute: ComputeAllocation | undefined;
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
  const cancellation = new AbortController();
  const abort = () => {
    cancellation.abort();
  };
  shutdown.addEventListener('abort', abort, { once: true });
  if (shutdown.aborted) {
    abort();
  }
  let controlFailure: Error | undefined;
  const fail = (error: unknown) => {
    controlFailure ??= error instanceof Error ? error : new Error('Runtime coordination failed.');
    abort();
  };
  const stopPlacement = (member: typeof first, granted: NonNullable<typeof first.granted>) => {
    member.stopping ??= measureControllerPhase(
      'stop',
      () =>
        kubernetesControl(config, {
          ...granted.operation,
          operation: 'stop',
          identity: granted.placement.identity,
        }).then((proof) => kubernetesStopProofSchema.parse(proof)),
      member.scope,
    );
    return member.stopping;
  };
  const stopMember = (member: typeof first) => {
    member.cancel.abort();
    if (!group) {
      abort();
    }
    if (member.granted) {
      // Settlement awaits the same stop proof and retains the attempt on failure.
      void stopPlacement(member, member.granted).catch(() => {});
    }
  };
  const leaseLive = (member: typeof first) => {
    if (member.cancel.signal.aborted || cancellation.signal.aborted) {
      return false;
    }
    if (!member.completed && performance.now() >= member.leaseDeadline) {
      stopMember(member);
      return false;
    }
    return true;
  };
  const armLeaseTimer = (member: typeof first) => {
    clearTimeout(member.leaseTimer);
    if (leaseLive(member) && !member.completed) {
      member.leaseTimer = setTimeout(
        () => {
          armLeaseTimer(member);
        },
        Math.ceil(member.leaseDeadline - performance.now()),
      );
    }
  };
  const handleRequest = async (line: string) => {
    cancellation.signal.throwIfAborted();
    const request = controllerRuntimeRequestSchema.parse(JSON.parse(line));
    const member = members.get(request.trial_id);
    if (!member || member.scope.attempt !== request.attempt) {
      throw new Error('Runtime request differs from its owned attempt.');
    }
    const { scope, root } = member;
    if (request.event === 'trial_completed') {
      if (
        (!group && !compute) ||
        member.completed ||
        member.denied ||
        member.granted?.placement.intent.pod_name !==
          'trial-' + request.harbor_trial_id.replaceAll('-', '')
      ) {
        throw new Error('Runtime completion has no matching start grant.');
      }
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
      if (group && compute) {
        void stopPlacement(member, member.granted).catch(fail);
      }
      return controllerRuntimeReplySchema.parse({
        protocol: 'controller_kubernetes_v1',
        request_id: request.request_id,
        status: 'recorded',
      });
    }
    if (member.requested) {
      throw new Error('Unexpected duplicate runtime placement request.');
    }
    member.requested = true;
    const native = resolve(request.harbor_directory);
    if (
      native !==
      join(
        assignment.directory,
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
    const signal = AbortSignal.any([cancellation.signal, member.cancel.signal]);
    const assertLease = () => {
      leaseLive(member);
      signal.throwIfAborted();
    };
    const granted = leaseLive(member)
      ? await placeControllerTrial({
          config,
          pool,
          scope,
          root,
          contextId: request.harbor_trial_id,
          environment: { ...placedKubernetes(member.work), resources: profile.main },
          signal,
          assertLease,
          waitForPlacement,
          ...(compute ? { compute } : {}),
          work: member.work,
        }).catch((error: unknown) => {
          // A refused or cancelled launch is an intentional denial. Its own
          // path records the outcome; it must not become a launch failure.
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
        })
      : null;
    if (granted) {
      member.granted = granted;
      if (!leaseLive(member)) {
        stopMember(member);
      }
    }
    member.denied = !granted || member.cancel.signal.aborted;
    cancellation.signal.throwIfAborted();
    return controllerRuntimeReplySchema.parse({
      protocol: 'controller_kubernetes_v1',
      request_id: request.request_id,
      ...(granted && !member.denied
        ? { status: 'granted', placement: granted.placement }
        : { status: 'denied', reason: 'unavailable' }),
    });
  };
  const handlers = new Set<ReturnType<typeof handleRequest>>();
  const dispatch = (line: string) => {
    const handler = handleRequest(line);
    handlers.add(handler);
    void handler.then(
      () => handlers.delete(handler),
      (error: unknown) => {
        handlers.delete(handler);
        fail(error);
      },
    );
    return handler;
  };
  let connected = false;
  const sockets = new Set<Socket>();
  const server = framed
    ? undefined
    : createServer((socket) => {
        if (connected) {
          socket.destroy();
          return;
        }
        connected = true;
        sockets.add(socket);
        socket.on('error', abort);
        socket.once('close', () => sockets.delete(socket));
        let receivedBytes = 0;
        socket.on('data', (data: Buffer) => {
          receivedBytes += data.byteLength;
          if (receivedBytes > 65536) {
            fail(new Error('Runtime placement input exceeded its allowance.'));
            socket.destroy();
          }
        });
        const lines = createInterface({ input: socket, crlfDelay: Infinity });
        lines.on('line', (line) => {
          void dispatch(line).then(
            (reply) => {
              socket.write(JSON.stringify(reply) + '\n');
            },
            () => socket.destroy(),
          );
        });
      });
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    await chmod(socketPath, 0o660);
    await chown(socketPath, 0, 2000);
  }
  const heartbeatMember = async (member: typeof first) => {
    const signal = AbortSignal.any([cancellation.signal, member.cancel.signal]);
    while (!member.denied && leaseLive(member)) {
      const attempted = performance.now();
      let renewed: boolean;
      try {
        renewed = await renewTrialLease(pool, member.scope);
      } catch (error) {
        if (!leaseLive(member)) {
          return;
        }
        // An ApiError (such as TRIAL_SCOPE_STALE) is a definite refusal. Anything else is
        // transient: keep the siblings and retry next tick only while the lease can still be live.
        const refused = error instanceof ApiError;
        console.error(
          JSON.stringify({
            event: refused
              ? 'controller_trial_lease_refused'
              : 'controller_trial_lease_renewal_failed',
            trial_id: member.scope.trial_id,
            attempt: member.scope.attempt,
            ...leaseFailureDetail(error),
          }),
        );
        if (!refused) {
          await delay(leaseRenewalTickMs, undefined, { signal });
          continue;
        }
        renewed = false;
      }
      if (!leaseLive(member)) {
        return;
      }
      if (renewed) {
        // The database writes the lease after this call begins. A late reply cannot extend it locally.
        member.leaseDeadline = attempted + controllerTrialLeaseMs - leaseStopLeadMs;
        armLeaseTimer(member);
      } else if (!member.completed) {
        stopMember(member);
        return;
      }
      await delay(leaseRenewalTickMs, undefined, { signal });
    }
  };
  try {
    for (const member of members.values()) {
      armLeaseTimer(member);
      // A pending database call must not delay cleanup. Its eventual result checks cancellation.
      void heartbeatMember(member).catch((error: unknown) => {
        if (!cancellation.signal.aborted && !member.cancel.signal.aborted) {
          fail(error);
        }
      });
    }
    cancellation.signal.throwIfAborted();
    if (computeImage) {
      compute = await placeComputeRuntime(
        config,
        {
          scope,
          ...(group ? { group } : {}),
          image: computeImage,
          diskMiB: work.resources.disk_mib * members.size,
        },
        cancellation.signal,
        waitForPlacement,
      );
      cancellation.signal.throwIfAborted();
      if (inputs) {
        await stageComputeInputs(config, compute, inputs, cancellation.signal);
      }
    }
    const { code, stdout, stderr } = await runBoundedChild(
      config,
      {
        unit,
        directory: runtime,
        entry: 'kubernetes.js',
        observe: (line) => {
          const event = controllerAgentActivitySchema.parse(JSON.parse(line));
          const member = [...members.values()].find(
            (value) =>
              value.granted?.placement.intent.pod_name ===
              'trial-' + event.harbor_trial_id.replaceAll('-', ''),
          );
          if (member) {
            observeControllerAgent(member.scope, event.phase, event.active);
          }
        },
        invocation,
        ...(framed ? { dispatch } : {}),
        ...(compute ? { compute } : {}),
      },
      cancellation.signal,
    );
    abort();
    await Promise.allSettled(handlers);
    const secrets = [...members.values()].flatMap((member) => [
      member.model.nonce,
      ...member.targets.secrets,
    ]);
    const redact = (output: string) =>
      secrets.reduce((text, secret) => text.replaceAll(secret, '[REDACTED]'), output);
    const decoded: unknown = JSON.parse(stdout.trim() || 'null');
    const grouped = group ? controllerRuntimeGroupResultSchema.safeParse(decoded) : null;
    const result = grouped ?? controllerRuntimeResultSchema.safeParse(decoded);
    const outcome = result.success ? result.data : null;
    const memberResults = grouped?.success ? grouped.data.attempts : undefined;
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
        (code !== 0 && outcome.status === 'completed'))
    ) {
      throw new Error('Runtime outcome differs from its assigned execution or process exit.');
    }
    const settlements = await Promise.allSettled(
      [...members.values()].map(async (member) => {
        const ownStatus = group
          ? memberResults?.find((trial) => trial.trial_id === member.scope.trial_id)?.status
          : outcome?.status;
        await saveControllerFact(join(member.root, 'runtime-exit.json'), {
          scope: member.scope,
          code,
          stdout: redact(stdout),
          stderr: redact(stderr),
          ...(group && ownStatus ? { member_status: ownStatus } : {}),
        });
        if (!member.granted) {
          if (!member.denied) {
            await markTrialUncertain(pool, member.scope);
          }
          return;
        }
        const { placement } = member.granted;
        const proof = await stopPlacement(member, member.granted);
        if (compute) {
          await revokeComputeTrialAccess(config, compute, placement.identity.name);
        }
        const confirmed =
          outcome &&
          ownStatus &&
          !controlFailure &&
          !member.cancel.signal.aborted &&
          (group ? code === 0 || code === 1 : code === (ownStatus === 'completed' ? 0 : 1));
        const completion =
          !confirmed && (group || compute) && member.completed
            ? await readControllerMemberCompletion(member.root, member.scope, placement.intent)
            : null;
        await saveControllerFact(join(member.root, 'outcome.json'), {
          scope: member.scope,
          result: confirmed
            ? { execution_id: scope.execution_id, resources: outcome.resources, status: ownStatus }
            : (completion?.result ?? { execution_id: scope.execution_id, status: 'unknown' }),
          ...(completion ? { member_completion_sha256: completion.sha256 } : {}),
          proof,
          directory: assignment.directory,
        });
        await holdTrialFinalization(pool, member.scope, proof, !confirmed && !completion);
      }),
    );
    if (settlements.some((settlement) => settlement.status === 'rejected')) {
      throw new Error('One or more original runtime members require recovery.');
    }
    if (controlFailure) {
      throw controlFailure;
    }
    // A claimed attempt that returns from the runtime without ever requesting a
    // launch has no recorded cause; recovery would otherwise release it as an
    // unexplained abandonment. A denied request, cancellation, preparation hold,
    // observation failure or sibling stop already names its own outcome and
    // must not become a launch failure. Name only the never-requested attempts
    // of a runtime where no member reported an intentional denial.
    const intentionalDenial = [...members.values()].some((member) => member.denied);
    const skipped = intentionalDenial
      ? []
      : [...members.values()].filter((member) => !member.granted && !member.requested);
    if (skipped.length > 0) {
      const harborFailure =
        code === 0
          ? undefined
          : stderr
              .split(/\r?\n/u)
              .map((line) => controlStrippedText(line))
              .filter((line) => line.startsWith('runtime job exited '))
              .at(-1);
      throw new ControllerLaunchSkippedError(
        skipped.map((member) => member.scope),
        'The runtime finished without launching ' +
          (skipped.length === 1 ? 'the claimed attempt' : 'one or more claimed attempts') +
          ': no launch was requested' +
          (harborFailure ? ': ' + harborFailure.slice(0, 256) : '') +
          '.',
      );
    }
  } finally {
    for (const member of members.values()) {
      clearTimeout(member.leaseTimer);
      observeControllerAgent(member.scope, 'task', false);
    }
    abort();
    shutdown.removeEventListener('abort', abort);
    for (const socket of sockets) {
      socket.destroy();
    }
    await Promise.allSettled([
      ...handlers,
      ...[...members.values()].flatMap((member) => (member.stopping ? [member.stopping] : [])),
    ]);
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  }
};
