import { serverError } from '../../failures.ts';
import { apiImageRepository } from '../../images.ts';
import type { ModelGatewayConfig } from '../../model-gateway.ts';
import type { K3dServerState } from '../../server.schema.ts';
import { writeServerState } from '../../state.ts';
import { importApiImage } from '../docker-images.ts';
import { prepareSecretKeys } from '../secrets/secret-keys.ts';
import { prepareModelGateway } from '../secrets/model-config.ts';
import { prepareRegistrySecrets } from '../secrets/registry.ts';
import {
  localBootstrapRelease,
  missingBootstrapPrerequisites,
  verifyLocalControllerTeardown,
} from './bootstrap.ts';
import type { InstallContext, InstallState, TrialApparmor } from './context.ts';

type Release = Awaited<ReturnType<typeof localBootstrapRelease>>;

export type BootstrapPlan = { resumeController: boolean; replaceBootstrap: boolean };

/**
 * No key: this run installs no gateway, so an address a previous run recorded
 * no longer describes anything. Dropping it makes a later keyed run reissue
 * the certificate for the address it reads.
 */
export const dropStaleGatewayAddress = async ({ record, gatewayConfig }: InstallState) => {
  if (!gatewayConfig && record.model_gateway_address !== undefined) {
    delete record.model_gateway_address;
    await writeServerState(record);
  }
};

export const importImage = async (context: InstallContext, tag: string) => {
  context.progress('import');
  await importApiImage(context.run, {
    image: `${apiImageRepository}:${tag}`,
    socket: context.socket,
    // Only a pulled release image has a digest reference; a build or an explicit tag is local.
    pulled: context.dependencies.imageTag === undefined ? context.released?.api : undefined,
    delayMs: context.dependencies.importRetryDelayMs,
  });
  context.progress('install');
};

const assertResumable = (recordedActivation: boolean, apparmor: TrialApparmor | undefined) => {
  if (recordedActivation && apparmor === undefined) {
    throw serverError(
      'INSTALL_FAILED',
      'The recorded trial controller cannot be resumed without its images.',
      'Run malm server up from a source checkout to build and push the controller images.',
    );
  }
};

const findRelease = async (
  { run, target, clusterExists, existing }: InstallContext,
  { record, gatewayConfig }: InstallState,
  recordedActivation: boolean,
) => {
  const retryingBootstrap =
    clusterExists &&
    gatewayConfig !== undefined &&
    existing?.status === 'in_progress' &&
    record.model_gateway_address === undefined;
  return recordedActivation || retryingBootstrap
    ? await localBootstrapRelease(run, target, recordedActivation)
    : undefined;
};

const canResume = (record: K3dServerState, recordedActivation: boolean, release: Release) =>
  recordedActivation && release !== undefined && record.model_gateway_address !== undefined;

const verifyTeardown = async (
  { run, target }: InstallContext,
  flags: { recordedActivation: boolean; resumeController: boolean; release: Release },
) => {
  const { recordedActivation, resumeController, release } = flags;
  if (!resumeController && (recordedActivation || release?.status === 'failed')) {
    await verifyLocalControllerTeardown(run, target, release !== undefined);
  }
};

// Helm treats a failed release as an upgrade. Its migration hook needs resources
// that a partial install may have failed to create.
const needsReplace = async (
  { run, target }: InstallContext,
  resumeController: boolean,
  release: Release,
) =>
  !resumeController &&
  release?.status === 'failed' &&
  (await missingBootstrapPrerequisites(run, target));

const dropBootstrapAddress = async (
  record: K3dServerState,
  recordedActivation: boolean,
  resumeController: boolean,
) => {
  if (recordedActivation && !resumeController && record.model_gateway_address !== undefined) {
    // The bootstrap certificate needs a new SAN even if Kubernetes reuses the old IP.
    delete record.model_gateway_address;
    await writeServerState(record);
  }
};

/**
 * The address is written before the enabling upgrade and cleared after
 * verified teardown. With only the AppArmor marker left, Helm may report
 * a release from recovery bootstrap even though activation never started.
 */
export const planBootstrap = async (
  context: InstallContext,
  state: InstallState,
): Promise<BootstrapPlan> => {
  const { record } = state;
  const recordedActivation = context.clusterExists && record.trial_apparmor !== undefined;
  assertResumable(recordedActivation, state.apparmor);
  const release = await findRelease(context, state, recordedActivation);
  const resumeController = canResume(record, recordedActivation, release);
  await verifyTeardown(context, { recordedActivation, resumeController, release });
  const replaceBootstrap = await needsReplace(context, resumeController, release);
  await dropBootstrapAddress(record, recordedActivation, resumeController);
  return { resumeController, replaceBootstrap };
};

type GatewaySecret = {
  record: K3dServerState;
  namespaceCreated: boolean;
  secretCreated: boolean;
  config: ModelGatewayConfig | undefined;
  configRevision?: string | undefined;
};

export type PreparedSecrets = {
  record: K3dServerState;
  gatewaySecretCreated: boolean;
  servedConfig: ModelGatewayConfig | undefined;
  configRevision: string | undefined;
};

const prepareGatewaySecret = async (
  { run, target }: InstallContext,
  { record, gatewayConfig }: InstallState,
): Promise<GatewaySecret> => {
  if (!gatewayConfig) {
    return { record, namespaceCreated: false, secretCreated: false, config: undefined };
  }
  return prepareModelGateway({
    run,
    target,
    record,
    config: gatewayConfig,
    namespaceCreated: false,
  });
};

/** The chart mounts these Secrets, so they exist before the install. */
export const prepareSecrets = async (
  context: InstallContext,
  state: InstallState,
): Promise<PreparedSecrets> => {
  const { run, target } = context;
  const gateway = await prepareGatewaySecret(context, state);
  // The k3d namespace is removed with the cluster, so it is never recorded.
  const record = await prepareRegistrySecrets({
    run,
    target,
    record: gateway.record,
    namespaceCreated: gateway.namespaceCreated,
  });
  // The chart mounts this Secret into the API and the report publisher, so it
  // exists before the install. The namespace is there by now: the registry
  // Secrets were applied into it.
  await prepareSecretKeys(run, target);
  return {
    record,
    gatewaySecretCreated: gateway.secretCreated,
    servedConfig: gateway.config,
    configRevision: gateway.configRevision,
  };
};
