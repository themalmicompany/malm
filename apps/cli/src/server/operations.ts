import { lstat } from 'node:fs/promises';
import { confirm } from '@clack/prompts';
import type { CliError } from '../errors.ts';
import { claudePlanContainerTokenPath } from '../claude-plan/connection.ts';
import { createHttpClient } from '@malm/http-client';
import type { z } from 'zod';
import {
  assertRegistryIdentity,
  chartPvcNames,
  clusterOwned,
  containerStatus,
  controllerNamespace,
  deleteOwnedSecrets,
  helmContainer,
  installServer,
  k3dTarget,
  kubectlContainer,
  listHelmReleases,
  redactToolOutput,
  removeLocalSignIn,
  requirePreparationPool,
  required,
  selectServerAdmin,
  serverCluster,
  serverError,
  serverNamespace,
  serverRelease,
  verifyLocalControllerTeardown,
  type ServerPhase,
  type ToolTarget,
} from './lifecycle.ts';
import { hasProviderKey, readProviderKeys } from './model-gateway.ts';
import { runProcess, streamProcess } from './process.ts';
import { releaseSource } from './server-images.ts';
import { requireLocalRuntimeSource, requireServerSource } from './source.ts';
import {
  podListSchema,
  serverLogsOptionsSchema,
  serverResetOptionsSchema,
  serverStatusSchema,
  trialPodNameSchema,
  type PodList,
  type ServerState,
  type ServerStatus,
} from './server.schema.ts';
import {
  hasServerKubeconfig,
  readServerState,
  withServerMutationLock,
  writeServerState,
} from './state.ts';

const keptSecrets = [
  `${serverRelease}-credentials`,
  `${serverRelease}-auth-credentials`,
  `${serverRelease}-controller-credentials`,
];
const contentTagPattern = /^sha-[a-f0-9]{12}$/u;
const trialArtifactNote =
  'Trial command output is in the evaluation artifacts; container logs show only the pod wrapper.';

/** One deterministic name per CLI process, so a leaked logs container can be found. */
const logsContainerName = (): string => `malm-logs-${String(process.pid)}`;

const podSummary = (pod: PodList['items'][number]) => {
  const statuses = pod.status?.containerStatuses ?? [];
  const total = pod.spec?.containers.length ?? statuses.length;
  return {
    name: pod.metadata.name,
    ready: `${String(statuses.filter((status) => status.ready).length)}/${String(total)}`,
    phase: pod.status?.phase ?? 'Unknown',
    restarts: statuses.reduce((sum, status) => sum + status.restartCount, 0),
  };
};

const upArgv = ['malm', 'server', 'up'];

const claudePlanConnectArgv = [
  'malm',
  'plan',
  'connect',
  'claude',
  '--container-token',
  '--profile',
  'default',
];

// A file check, not `malm plan status`, which spawns `claude` and could hang this read-only command.
const claudePlanConnected = async (): Promise<boolean> => {
  const info = await lstat(claudePlanContainerTokenPath('default')).catch(() => undefined);
  return info?.isFile() === true && info.size > 0;
};

const readinessOf = async (state: ServerState): Promise<ServerStatus['readiness']> => {
  const planConnected = await claudePlanConnected();
  const trials = state.trial_apparmor !== undefined;
  const image = state.controller_images !== undefined;
  const apparmor = trials ? (state.trial_apparmor === 'required' ? 'ready' : 'n-a') : 'not-ready';
  return {
    admin_created: state.admin
      ? { ready: true, next: null }
      : {
          ready: false,
          next: [
            ...upArgv,
            '--admin-email',
            '<email>',
            '--admin-name',
            '<name>',
            '--admin-org',
            '<org>',
          ],
        },
    trials_enabled: trials
      ? { ready: true, reason: null, next: null }
      : { ready: false, reason: 'MODEL_KEY_MISSING', next: upArgv },
    node_image: {
      image: image ? 'ready' : 'not-ready',
      apparmor,
      next: image && apparmor !== 'not-ready' ? null : upArgv,
    },
    claude_plan: planConnected
      ? { connected: true, next: null }
      : { connected: false, next: claudePlanConnectArgv },
  };
};

const probeApi = async (origin: string): Promise<number> => {
  const response = await createHttpClient(origin)('/v1/public/oauth-client', { timeoutMs: 5000 });
  response.body.destroy();
  return response.status;
};

/** `malm server status`: a read-only snapshot built from the recorded runtime's tools. */
export const serverStatus = async (
  dependencies: {
    run?: typeof runProcess;
    probe?: (origin: string) => Promise<number>;
  } = {},
): Promise<ServerStatus> => {
  const run = dependencies.run ?? runProcess;
  const probe = dependencies.probe ?? probeApi;
  const state = await readServerState();
  const runtime = state?.runtime ?? null;
  let status: string | undefined;
  try {
    status = await containerStatus(run, `k3d-${serverCluster}-server-0`);
  } catch (error) {
    // Without a record there is nothing to report, even when Docker is unavailable.
    if (state) {
      throw error;
    }
    status = undefined;
  }
  const exists = status !== undefined;
  const owned = exists ? await clusterOwned(run) : false;
  const running = status === 'running' && owned;
  let release: ServerStatus['release'] = null;
  let pods: ServerStatus['pods'] = [];
  if (running && (await hasServerKubeconfig())) {
    const target = k3dTarget();
    const releases = await listHelmReleases(run, target);
    const selected = releases.find((entry) => entry.name === serverRelease);
    release = selected
      ? { name: selected.name, status: selected.status, revision: selected.revision }
      : null;
    const listed = required(
      await run([
        ...kubectlContainer(serverNamespace, { target }),
        'get',
        'pods',
        '--output',
        'json',
      ]),
      'PODS_STATUS_FAILED',
      'kubectl could not list the local Malm pods.',
      'Check the cluster connection, then run malm server status again.',
    );
    try {
      pods = podListSchema
        .parse(JSON.parse(listed.stdout))
        .items.map(podSummary)
        .sort((left, right) => left.name.localeCompare(right.name));
    } catch {
      throw serverError(
        'PODS_STATUS_INVALID',
        'kubectl returned pod data this CLI cannot read.',
        'Check the pinned kubectl version in this CLI, then run malm server status again.',
      );
    }
  }
  const origin = state?.origin ?? null;
  let reachable = false;
  let apiError: string | undefined;
  if (running && release !== null && origin !== null) {
    try {
      await probe(origin);
      reachable = true;
    } catch {
      // Keep the snapshot; the command reports the code and exits non-zero.
      apiError = 'API_UNREACHABLE';
    }
  }
  return serverStatusSchema.parse({
    runtime,
    state: state
      ? {
          exists: true,
          phase: state.status === 'ready' ? 'complete' : 'in_progress',
          port: state.port,
          origin: state.origin,
          profile: state.profile,
        }
      : { exists: false },
    cluster: { exists, owned, running },
    release,
    pods,
    api: { origin, reachable, ...(apiError ? { error: apiError } : {}) },
    readiness: state?.status === 'ready' && running ? await readinessOf(state) : null,
    ...(state?.trial_apparmor_warning ? { warnings: [state.trial_apparmor_warning] } : {}),
  });
};

const trialPodName = async (
  run: typeof runProcess,
  target: ToolTarget,
  podName: string,
): Promise<{ namespace: string; pod: string }> => {
  const namespace = await controllerNamespace(run, target);
  const result = await run([
    ...kubectlContainer(namespace, { target }),
    'get',
    'pods',
    '--selector',
    `malm.io/runtime-name=${podName}`,
    '--output',
    'json',
  ]);
  if (result.code !== 0) {
    const stderr = redactToolOutput(result.stderr);
    throw serverError(
      'TRIAL_QUERY_FAILED',
      'kubectl could not look up the trial pod.',
      `Check that namespace ${namespace} exists and the controller is running, then retry.`,
      stderr ? { stderr } : {},
    );
  }
  const names = podListSchema
    .parse(JSON.parse(result.stdout))
    .items.map((pod) => pod.metadata.name)
    .sort((left, right) => left.localeCompare(right));
  const pod = names[0];
  if (!pod) {
    throw serverError(
      'TRIAL_POD_NOT_FOUND',
      `No trial pod named ${podName} is running in ${namespace}.`,
      'List the trial pods with kubectl, then use the runtime or child id from the pod name.',
    );
  }
  return { namespace, pod };
};

const trialInspectFailed = (stderr: string): CliError => {
  const redacted = redactToolOutput(stderr);
  return serverError(
    'TRIAL_INSPECT_FAILED',
    "kubectl could not read the trial pod's status or events.",
    'Check that the controller and its trial namespace are healthy, then retry.',
    redacted ? { stderr: redacted } : {},
  );
};

/** `malm server logs`: stream one command's output to this terminal. */
export const serverLogs = async (
  target: 'api' | 'controller' | 'trial',
  id: string | undefined,
  raw: z.input<typeof serverLogsOptionsSchema>,
  dependencies: {
    run?: typeof runProcess;
    stream?: (argv: string[]) => Promise<number>;
    write?: (text: string) => void;
  } = {},
): Promise<void> => {
  const run = dependencies.run ?? runProcess;
  const stream = dependencies.stream ?? streamProcess;
  const write = dependencies.write ?? ((text: string) => process.stdout.write(text));
  const options = serverLogsOptionsSchema.parse(raw);
  const toolTarget = k3dTarget();
  const tail = ['--tail', String(options.tail), ...(options.follow ? ['--follow'] : [])];
  const logsContainer = (namespace: string = serverNamespace) =>
    kubectlContainer(namespace, { init: true, name: logsContainerName(), target: toolTarget });
  let argv: string[];
  if (target === 'trial') {
    const parsed = trialPodNameSchema.safeParse(id);
    if (!parsed.success) {
      throw serverError(
        'TRIAL_ID_INVALID',
        'A trial id is a runtime id, runtime-<id> or child-<id>.',
        'Run malm server logs trial <id>, or use api or controller.',
      );
    }
    const found = await trialPodName(run, toolTarget, parsed.data);
    const base = kubectlContainer(found.namespace, { target: toolTarget });
    // Trial commands run through exec, so the container logs only show the wrapper;
    // the pod status, its events and the artifact note explain what happened.
    const podStatus = await run([...base, 'get', 'pod', found.pod]);
    if (podStatus.code !== 0) {
      throw trialInspectFailed(podStatus.stderr);
    }
    write(podStatus.stdout);
    const events = await run([
      ...base,
      'get',
      'events',
      '--field-selector',
      `involvedObject.name=${found.pod}`,
    ]);
    if (events.code !== 0) {
      throw trialInspectFailed(events.stderr);
    }
    write(events.stdout);
    write(`${trialArtifactNote}\n`);
    argv = [...logsContainer(found.namespace), 'logs', found.pod, ...tail];
  } else {
    if (target === 'controller') {
      // A disabled controller has no Deployment; report it instead of a logs error.
      await controllerNamespace(run, toolTarget);
    }
    argv = [...logsContainer(), 'logs', `deploy/${serverRelease}-${target}`, ...tail];
  }
  const code = await stream(argv);
  if (code !== 0) {
    throw serverError(
      'LOGS_UNAVAILABLE',
      `Streaming ${target} logs stopped with exit code ${String(code)}.`,
      'Check that the selected workload exists and is running, then retry.',
    );
  }
};

/** The prompt names everything the reset destroys, not just "the data". */
export const resetConfirmationMessage =
  'Reset deletes the local database (accounts, organizations, evaluations), Redis, object storage, controller state and generated credentials, then reinstalls. Continue?';

const confirmReset = async (
  dependencies: { confirm?: () => Promise<boolean>; stdinIsTty?: boolean },
  yes: boolean,
): Promise<boolean> => {
  if (yes) {
    return true;
  }
  const interactive = dependencies.stdinIsTty ?? process.stdin.isTTY;
  if (!interactive) {
    throw serverError(
      'RESET_CONFIRMATION_REQUIRED',
      'Resetting the local Malm server deletes its data and needs confirmation.',
      'Run malm server reset --yes in a non-interactive context.',
    );
  }
  const approved = await (
    dependencies.confirm ??
    (async () => (await confirm({ message: resetConfirmationMessage })) === true)
  )();
  if (!approved) {
    throw serverError(
      'RESET_CANCELLED',
      'Reset was cancelled; the local server was left untouched.',
      'Run malm server reset again and confirm, or pass --yes.',
    );
  }
  return true;
};

const currentImageTag = async (run: typeof runProcess, target: ToolTarget): Promise<string> => {
  const result = await run([
    ...kubectlContainer(serverNamespace, { target }),
    'get',
    'deployment',
    `${serverRelease}-api`,
    '--output',
    'jsonpath={.spec.template.spec.containers[0].image}',
  ]);
  const image = result.code === 0 ? result.stdout.trim() : '';
  const split = image.lastIndexOf(':');
  const tag = split === -1 ? '' : image.slice(split + 1);
  const repository = split === -1 ? '' : image.slice(0, split);
  if (!contentTagPattern.test(tag) || !/(?:^|\/)(?:malm\/api|malm-api)$/u.test(repository)) {
    throw serverError(
      'RESET_IMAGE_MISSING',
      'The installed API image tag could not be reused.',
      'Run malm server up to rebuild and reinstall the API image.',
    );
  }
  return tag;
};

const isPendingRelease = (status: string): boolean => status.startsWith('pending-');

/**
 * `malm server reset`: wipe the chart's data and the kept credentials, then
 * reinstall through the same path `up` uses. It acts only on a server the
 * record owns.
 */
export const serverReset = (
  ...args: Parameters<typeof resetServer>
): ReturnType<typeof resetServer> => withServerMutationLock(() => resetServer(...args));

const resetServer = async (
  raw: z.input<typeof serverResetOptionsSchema>,
  dependencies: {
    run?: typeof runProcess;
    confirm?: () => Promise<boolean>;
    stdinIsTty?: boolean;
    packageRoot?: string;
    progress?: (phase: ServerPhase) => void;
    log?: (message: string) => void;
  } = {},
) => {
  const run = dependencies.run ?? runProcess;
  const options = serverResetOptionsSchema.parse(raw);
  const explicitAdmin = selectServerAdmin(options);
  const state: ServerState | undefined = await readServerState();
  if (!state) {
    throw serverError(
      'RESET_NOT_OWNED',
      'No local Malm server record exists, so this CLI has nothing to reset.',
      'Run malm server up to create a local Malm server.',
    );
  }
  // Flags override the identity `up` recorded; without either, refuse before
  // confirming or deleting, because the reset would leave no admin to sign in.
  const admin = explicitAdmin ?? state.admin;
  if (!admin) {
    throw serverError(
      'RESET_ADMIN_REQUIRED',
      'Reset needs the first admin identity, and this record has none.',
      'Run malm server reset with --admin-email, --admin-name and --admin-org.',
    );
  }
  const target = k3dTarget();
  if ((await containerStatus(run, `k3d-${serverCluster}-server-0`)) !== 'running') {
    throw serverError(
      'RESET_NOT_OWNED',
      'The local Malm cluster is not running, so there is nothing to reset.',
      'Run malm server up to resume the cluster, or malm server down to remove its local files.',
    );
  }
  if (!(await clusterOwned(run))) {
    throw serverError(
      'RESET_NOT_OWNED',
      'The malm cluster was not created by this CLI, so it will not be reset.',
      'Remove it with Docker if you no longer need it. This command only resets a cluster it owns.',
    );
  }
  const releases = await listHelmReleases(run, target);
  const release = releases.find((entry) => entry.name === serverRelease);
  if (release && isPendingRelease(release.status)) {
    throw serverError(
      'RESET_RELEASE_PENDING',
      `The local release is ${release.status}, so it is unsafe to reset.`,
      'Run malm server down, then malm server up, and retry the reset when it is ready.',
      { release_status: release.status, revision: release.revision },
    );
  }
  const source =
    (await releaseSource(options.source, dependencies.packageRoot)) ??
    (await requireServerSource(options.source));
  await confirmReset(dependencies, options.yes);
  const providerKeys = await readProviderKeys({
    ...(dependencies.stdinIsTty === undefined ? {} : { stdinIsTty: dependencies.stdinIsTty }),
  });
  if (hasProviderKey(providerKeys) || options.claudePlan) {
    await requirePreparationPool(run);
    // A release pulls the runtime catalog instead of building it from source.
    if (
      state.controller_images?.runtime_catalog_sha256 === undefined &&
      source !== dependencies.packageRoot
    ) {
      await requireLocalRuntimeSource(source);
    }
  }
  await assertRegistryIdentity(run, state);
  // `up` records the tag once it builds; an interrupted first run has none, so read the Deployment.
  const imageTag = state.image_tag ?? (await currentImageTag(run, target));
  // Keep the address and AppArmor marker through teardown so a keyed retry
  // can distinguish a surviving release from a fresh install.
  const restart = { ...state };
  const writeProgress = () =>
    writeServerState({ ...restart, status: 'in_progress', image_tag: imageTag });
  const clearControllerRecord = async () => {
    if (restart.trial_apparmor === undefined && restart.model_gateway_address === undefined) {
      return;
    }
    // The reinstall needs a fresh gateway certificate, even if the IP is reused.
    delete restart.trial_apparmor;
    delete restart.model_gateway_address;
    await writeProgress();
  };
  await writeProgress();
  const warnings: string[] = [];
  if (release) {
    required(
      await run([
        ...helmContainer(target),
        'uninstall',
        serverRelease,
        '--namespace',
        serverNamespace,
        ...(state.trial_apparmor === undefined ? [] : ['--wait']),
      ]),
      'RESET_UNINSTALL_FAILED',
      'Helm could not uninstall the local release.',
      'Check Docker and the cluster connection, then run malm server reset again.',
    );
  }
  if (state.trial_apparmor !== undefined) {
    await verifyLocalControllerTeardown(run, target);
  }
  const pvcs = await chartPvcNames(run, target);
  if (pvcs.length) {
    required(
      await run([
        ...kubectlContainer(serverNamespace, { target }),
        'delete',
        'pvc',
        '--ignore-not-found',
        ...pvcs,
      ]),
      'RESET_DELETE_FAILED',
      'The local data volumes could not be deleted.',
      'Check the cluster connection, then run malm server reset again.',
    );
  }
  required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'delete',
      'secret',
      '--ignore-not-found',
      ...keptSecrets,
    ]),
    'RESET_DELETE_FAILED',
    'The kept local credentials could not be deleted.',
    'Check the cluster connection, then run malm server reset again.',
  );
  await deleteOwnedSecrets(run, target, state, warnings);
  await clearControllerRecord();
  const installed = await installServer(
    {
      // Unresolved, so a release install resolves its bundled files again.
      ...(options.source === undefined ? {} : { source: options.source }),
      claudePlan: options.claudePlan,
      adminEmail: admin.email,
      adminName: admin.name,
      adminOrg: admin.org,
      ...(admin.slug === undefined ? {} : { adminSlug: admin.slug }),
    },
    {
      run,
      imageTag,
      providerKeys,
      ...(dependencies.packageRoot ? { packageRoot: dependencies.packageRoot } : {}),
      ...(dependencies.progress ? { progress: dependencies.progress } : {}),
      ...(dependencies.log ? { log: dependencies.log } : {}),
      ...(dependencies.stdinIsTty === undefined ? {} : { stdinIsTty: dependencies.stdinIsTty }),
    },
  );
  // The old tokens now point at data that no longer exists; remove the stored
  // local sign-in the same way `down` does.
  const signIn = await removeLocalSignIn(state);
  return {
    reset: true,
    cluster: installed.cluster,
    runtime: installed.runtime,
    origin: installed.origin,
    profile: installed.profile,
    admin: installed.admin,
    sign_in_removed: signIn.removed,
    warnings: [...warnings, ...installed.warnings, ...(signIn.warning ? [signIn.warning] : [])],
    next: [
      ...installed.next,
      ...(signIn.removed
        ? ['The stored local sign-in was removed; run malm login to sign in again.']
        : []),
    ],
  };
};
