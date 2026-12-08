import { confirm } from '@clack/prompts';
import type { z } from 'zod';
import {
  assertRegistryIdentity,
  clusterOwned,
  containerStatus,
  installServer,
  k3dTarget,
  kubectlContainer,
  listHelmReleases,
  removeLocalSignIn,
  requirePreparationPool,
  selectServerAdmin,
  serverCluster,
  serverError,
  serverNamespace,
  serverRelease,
  type ServerPhase,
  type ToolTarget,
} from './lifecycle.ts';
import { hasProviderKey, readProviderKeys, type ModelProviderKeys } from './model-gateway.ts';
import { runProcess } from './process.ts';
import { releaseSource } from './server-images.ts';
import { requireLocalRuntimeSource, requireServerSource } from './source.ts';
import { serverResetOptionsSchema, type ServerState } from './server.schema.ts';
import { readServerState, withServerMutationLock } from './state.ts';
import { wipeServer, type HelmRelease, type ResetContext } from './reset-teardown.ts';

const contentTagPattern = /^sha-[a-f0-9]{12}$/u;

type ResetDependencies = {
  run?: typeof runProcess;
  confirm?: () => Promise<boolean>;
  stdinIsTty?: boolean;
  packageRoot?: string;
  progress?: (phase: ServerPhase) => void;
  log?: (message: string) => void;
};

type ResetOptions = z.infer<typeof serverResetOptionsSchema>;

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

/** The record and the admin the reinstall signs in, checked before anything is touched. */
const resetIdentity = async (options: ResetOptions) => {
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
  return { state, admin };
};

/** The running, owned cluster's release, refused while Helm is mid-operation. */
const ownedRelease = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<HelmRelease | undefined> => {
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
  return release;
};

/** Everything the reinstall needs is checked and confirmed before any data is deleted. */
const prepareReinstall = async (
  context: ResetContext,
  options: ResetOptions,
  dependencies: ResetDependencies,
): Promise<ModelProviderKeys> => {
  const source =
    (await releaseSource(options.source, dependencies.packageRoot)) ??
    (await requireServerSource(options.source));
  await confirmReset(dependencies, options.yes);
  const providerKeys = await readProviderKeys({
    ...(dependencies.stdinIsTty === undefined ? {} : { stdinIsTty: dependencies.stdinIsTty }),
  });
  if (hasProviderKey(providerKeys) || options.claudePlan) {
    await requirePreparationPool(context.run);
    // A release pulls the runtime catalog instead of building it from source.
    if (
      context.state.controller_images?.runtime_catalog_sha256 === undefined &&
      source !== dependencies.packageRoot
    ) {
      await requireLocalRuntimeSource(source);
    }
  }
  return providerKeys;
};

const reinstall = (
  run: typeof runProcess,
  plan: {
    options: ResetOptions;
    admin: NonNullable<ServerState['admin']>;
    imageTag: string;
    providerKeys: ModelProviderKeys;
  },
  dependencies: ResetDependencies,
) => {
  const { options, admin } = plan;
  return installServer(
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
      imageTag: plan.imageTag,
      providerKeys: plan.providerKeys,
      ...(dependencies.packageRoot ? { packageRoot: dependencies.packageRoot } : {}),
      ...(dependencies.progress ? { progress: dependencies.progress } : {}),
      ...(dependencies.log ? { log: dependencies.log } : {}),
      ...(dependencies.stdinIsTty === undefined ? {} : { stdinIsTty: dependencies.stdinIsTty }),
    },
  );
};

const resetResult = (
  installed: Awaited<ReturnType<typeof installServer>>,
  warnings: string[],
  signIn: Awaited<ReturnType<typeof removeLocalSignIn>>,
) => ({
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
});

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
  dependencies: ResetDependencies = {},
) => {
  const run = dependencies.run ?? runProcess;
  const options = serverResetOptionsSchema.parse(raw);
  const { state, admin } = await resetIdentity(options);
  const context: ResetContext = { run, target: k3dTarget(), state };
  const release = await ownedRelease(run, context.target);
  const providerKeys = await prepareReinstall(context, options, dependencies);
  await assertRegistryIdentity(run, state);
  // `up` records the tag once it builds; an interrupted first run has none, so read the Deployment.
  const imageTag = state.image_tag ?? (await currentImageTag(run, context.target));
  const warnings = await wipeServer(context, release, imageTag);
  const installed = await reinstall(run, { options, admin, imageTag, providerKeys }, dependencies);
  // The old tokens now point at data that no longer exists; remove the stored
  // local sign-in the same way `down` does.
  const signIn = await removeLocalSignIn(state);
  return resetResult(installed, warnings, signIn);
};
