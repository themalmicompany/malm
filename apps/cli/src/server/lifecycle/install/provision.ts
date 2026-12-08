import { buildApparmorNodeImage } from '../../apparmor.ts';
import { refuseActiveExecutionsOnReleaseChange } from '../../active-executions.ts';
import { trackBuild } from '../../build-progress.ts';
import { buildAndPushControllerImages, pullControllerImages } from '../../controller-images.ts';
import { serverError } from '../../failures.ts';
import { k3sImage } from '../../images.ts';
import { modelKeyRecoveryHint } from '../../local-controller.ts';
import {
  buildModelGatewayConfig,
  hasProviderKey,
  readProviderKeys,
  type ModelGatewayConfig,
} from '../../model-gateway.ts';
import { ensureServerPki } from '../../pki.ts';
import type { ServerState } from '../../server.schema.ts';
import { requireLocalRuntimeSource } from '../../source.ts';
import { writeServerState } from '../../state.ts';
import { activateCluster } from '../cluster.ts';
import { buildApiImage, imageContentTag, pullApiImage } from '../docker-images.ts';
import { dockerHasApparmor } from '../docker.ts';
import { requirePreparationPool, verifyLocalTrialApparmor } from '../node-health.ts';
import { network, serverNamespace } from '../names.ts';
import { kubectlContainer } from '../tools.ts';
import type { InstallContext, TrialApparmor } from './context.ts';

type ControllerImages = Awaited<ReturnType<typeof pullControllerImages>>;
type BuildRequest = { tag: string | undefined; sealRuntime: boolean };

// Read provider keys after preflight, before the long build, so a terminal
// prompts early and an invalid invocation never prompts at all.
const readGatewayConfig = async ({ dependencies, options, log }: InstallContext) => {
  const providerKeys =
    dependencies.providerKeys ??
    (await readProviderKeys({
      ...(dependencies.stdinIsTty === undefined ? {} : { stdinIsTty: dependencies.stdinIsTty }),
      ...(dependencies.providerPrompt === undefined ? {} : { prompt: dependencies.providerPrompt }),
      claudePlan: options.claudePlan,
      log,
    }));
  return hasProviderKey(providerKeys) || options.claudePlan
    ? buildModelGatewayConfig(providerKeys)
    : undefined;
};

// A keyed install put the trial controller in the release. Reinstalling
// without a key would fall back to chart defaults, which remove the trials
// Namespace, so refuse before the build or any Helm call. `trial_apparmor` is
// the durable activation marker; `controller_id` alone is only identity and
// never enables the controller.
const assertControllerKeepsKey = (
  { clusterExists, existing }: InstallContext,
  gatewayConfig: ModelGatewayConfig | undefined,
) => {
  if (clusterExists && gatewayConfig === undefined && existing?.trial_apparmor !== undefined) {
    throw serverError(
      'CONTROLLER_RETRY_REQUIRES_MODEL_KEY',
      'The running local cluster already has the trial controller enabled, and no provider key is set.',
      modelKeyRecoveryHint,
    );
  }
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

/** The model gateway this run installs, or undefined for a keyless install. */
export const resolveGateway = async (context: InstallContext) => {
  const gatewayConfig = await readGatewayConfig(context);
  assertControllerKeepsKey(context, gatewayConfig);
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

const pullReleaseImages = async (
  { run, log }: InstallContext,
  released: NonNullable<InstallContext['released']>,
  { tag, sealRuntime }: BuildRequest,
) => {
  let resolved = tag;
  if (resolved === undefined) {
    log('Pull: malm-api…');
    resolved = await pullApiImage(run, released.api);
  }
  const images = await pullControllerImages({ run, images: released, network, sealRuntime, log });
  return { tag: resolved, images };
};

const buildLocalImages = async (
  { run, source, log }: InstallContext,
  { tag, sealRuntime }: BuildRequest,
) => {
  // The runtime bundle script builds its tool image, the agent image and one reviewer per agent kind.
  const step = trackBuild((tag === undefined ? 1 : 0) + (sealRuntime ? 5 : 0) + 3, log);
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
  state: { record: ServerState; sealRuntime: boolean },
): Promise<{ tag: string; record: ServerState }> => {
  const { record, sealRuntime } = state;
  const tag = context.dependencies.imageTag;
  if (
    tag !== undefined &&
    !(sealRuntime && record.controller_images?.runtime_catalog_sha256 === undefined)
  ) {
    return { tag, record };
  }
  context.progress('build');
  const request = { tag, sealRuntime };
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
