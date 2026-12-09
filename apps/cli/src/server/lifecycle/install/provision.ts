import { buildApparmorNodeImage } from '../../apparmor.ts';
import { refuseActiveExecutionsOnReleaseChange } from '../../active-executions.ts';
import { trackBuild } from '../../build-progress.ts';
import { buildAndPushControllerImages } from '../../controller-images.ts';
import { pullControllerImages } from '../../release-images.ts';
import { k3sImage, pushToolImage } from '../../images.ts';
import {
  buildModelGatewayConfig,
  hasProviderKey,
  type ModelGatewayConfig,
} from '../../model-gateway.ts';
import { ensureServerPki } from '../../pki.ts';
import type { ServerState } from '../../server.schema.ts';
import { startRuntimeImageDownload } from '../../runtime-images.ts';
import { requireLocalRuntimeSource } from '../../source.ts';
import { writeServerState } from '../../state.ts';
import { activateCluster } from '../cluster.ts';
import { buildApiImage, imageContentTag, pullApiImage } from '../docker-images.ts';
import { dockerHasApparmor } from '../docker.ts';
import { requirePreparationPool, verifyLocalTrialApparmor } from '../node-health.ts';
import { network, serverNamespace } from '../names.ts';
import { kubectlContainer } from '../tools.ts';
import type { InstallContext, InstallDependencies, TrialApparmor } from './context.ts';

type ControllerImages = Awaited<ReturnType<typeof pullControllerImages>>;
type BuildRequest = {
  tag: string | undefined;
  sealRuntime: boolean;
  prefetched?: Promise<string> | undefined;
};

// `server up` reads no provider key. A cluster whose trial controller is already
// enabled keeps it: the empty config merges with the stored gateway routes, so the
// upgrade never falls back to chart defaults that would remove the trials Namespace.
// `trial_apparmor` is the durable activation marker; `controller_id` alone never
// enables the controller.
const readGatewayConfig = ({ dependencies, clusterExists, existing }: InstallContext) => {
  const providerKeys = dependencies.providerKeys ?? {};
  return hasProviderKey(providerKeys) || (clusterExists && existing?.trial_apparmor !== undefined)
    ? buildModelGatewayConfig(providerKeys)
    : undefined;
};

const needsRuntimeSource = ({ released, existing, dependencies }: InstallContext) =>
  !released &&
  (dependencies.imageTag === undefined ||
    existing?.controller_images?.runtime_catalog_sha256 === undefined);

/** What the trial controller needs before any build: the preparation pool and the runtime source. */
export const requireControllerPrerequisites = async (context: InstallContext) => {
  if (context.clusterExists) {
    await requirePreparationPool(context.run);
  }
  if (needsRuntimeSource(context)) {
    await requireLocalRuntimeSource(context.source);
  }
};

/** The model gateway this run installs or keeps, or undefined for a keyless install. */
export const resolveGateway = async (context: InstallContext) => {
  const gatewayConfig = readGatewayConfig(context);
  if (gatewayConfig !== undefined) {
    await requireControllerPrerequisites(context);
  }
  return gatewayConfig;
};

/** The AppArmor mode trial pods run with; an unavailable mode is logged, not fatal. */
export const checkTrialApparmor = async ({ run, source, log }: InstallContext) => {
  const apparmor = await verifyLocalTrialApparmor(run, source);
  if (apparmor.mode === 'local-unavailable') {
    log(apparmor.warning);
  }
  return apparmor;
};

/** Create or resume the cluster and registry, and check the trial AppArmor mode when keyed. */
export const provisionCluster = async (
  context: InstallContext,
  gatewayConfig: ModelGatewayConfig | undefined,
): Promise<{ record: ServerState; apparmor: TrialApparmor | undefined }> => {
  const { run, source, clusterExists, dependencies } = context;
  // Nodes are fixed at creation, so an AppArmor host always gets the parser-capable image:
  // a keyless cluster can then take keys or a Claude plan later without being recreated.
  const nodeImage =
    !clusterExists && (await dockerHasApparmor(run))
      ? await buildApparmorNodeImage(run, source)
      : k3sImage;
  context.progress('cluster');
  // The registry serves TLS from its first start, so its certificates are
  // created before `registry create` mounts them.
  const { pki } = await ensureServerPki();
  const tag = dependencies.imageTag;
  const record = await activateCluster({
    run,
    socket: context.socket,
    port: context.port,
    existing: context.existing,
    clusterExists,
    registryExists: context.registryExists,
    nodeImage,
    ...(tag === undefined ? {} : { tag }),
    admin: context.admin,
    pki: pki.directory,
  });
  const apparmor = gatewayConfig ? await checkTrialApparmor(context) : undefined;
  return { record, apparmor };
};

/**
 * Start the downloads that need no registry while the cluster is created: the API
 * image and the copy tool. A failure surfaces when the build phase awaits the pull;
 * aborting `signal` stops the downloads.
 */
export const startReleasePull = (
  context: InstallContext,
  signal: AbortSignal,
): Promise<string> | undefined => {
  const { released, run, dependencies } = context;
  if (!released || dependencies.imageTag !== undefined) {
    return undefined;
  }
  // Best effort: a failed tool pull is retried, and reported, by the first copy.
  const tool = run(['docker', 'pull', '--quiet', pushToolImage], { signal }).catch(() => undefined);
  const pulled = Promise.all([pullApiImage(run, released.api, signal), tool]).then(([tag]) => tag);
  pulled.catch(() => undefined);
  return pulled;
};

const pullReleaseImages = async (
  { run, step }: InstallContext,
  released: NonNullable<InstallContext['released']>,
  { tag, sealRuntime, prefetched }: BuildRequest,
) => {
  let resolved = tag;
  if (resolved === undefined) {
    step('Pull: malm-api…');
    resolved = await (prefetched ?? pullApiImage(run, released.api));
  }
  const images = await pullControllerImages({ run, images: released, network, sealRuntime, step });
  return { tag: resolved, images };
};

const buildLocalImages = async (
  { run, source, log }: InstallContext,
  { tag, sealRuntime }: BuildRequest,
) => {
  // The runtime bundle script builds its tool image, four agent images and one reviewer per agent kind.
  const step = trackBuild((tag === undefined ? 1 : 0) + (sealRuntime ? 8 : 0) + 3, log);
  let resolved = tag;
  if (resolved === undefined) {
    await step('malm-api', 1, () => buildApiImage(run, source));
    resolved = await imageContentTag(run);
  }
  const images = await buildAndPushControllerImages({ run, source, network, sealRuntime, step });
  return { tag: resolved, images };
};

const refuseActiveExecutions = async (context: InstallContext, images: ControllerImages) => {
  const { run, existing } = context;
  await refuseActiveExecutionsOnReleaseChange(run, {
    kubectl: kubectlContainer(serverNamespace, { target: context.target }),
    existing,
    next: images,
  }).catch(async (error: unknown) => {
    // Activation rewrote the record; restore it so a rerun still sees the old release.
    if (existing) {
      await writeServerState(existing);
    }
    throw error;
  });
};

/** Build or pull what is missing, then record the tag and digests once everything is published. */
export const publishImages = async (
  context: InstallContext,
  state: {
    record: ServerState;
    sealRuntime: boolean;
    prefetched?: Promise<string> | undefined;
  },
): Promise<{ tag: string; record: ServerState }> => {
  const { record, sealRuntime, prefetched } = state;
  const tag = context.dependencies.imageTag;
  if (
    tag !== undefined &&
    !(sealRuntime && record.controller_images?.runtime_catalog_sha256 === undefined)
  ) {
    return { tag, record };
  }
  context.progress('build');
  const request = { tag, sealRuntime, prefetched };
  const built = context.released
    ? await pullReleaseImages(context, context.released, request)
    : await buildLocalImages(context, request);
  if (context.clusterExists) {
    await refuseActiveExecutions(context, built.images);
  }
  // Persist only after the catalog and all images are published.
  const published = { ...record, image_tag: built.tag, controller_images: built.images };
  await writeServerState(published);
  return { tag: built.tag, record: published };
};

/**
 * A release's runtime images download in a detached process on every install,
 * so a rerun resumes a failed or interrupted download; an eval waits only for
 * its own images.
 */
export const startRuntimeDownload = async (
  { startRuntimeDownload: start = startRuntimeImageDownload }: InstallDependencies,
  record: ServerState,
) => {
  if (record.controller_images?.runtime_images) {
    await start();
  }
};
