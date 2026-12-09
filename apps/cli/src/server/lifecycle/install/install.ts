import type { z } from 'zod';
import type { serverUpOptionsSchema, ServerState } from '../../server.schema.ts';
import { apiKeySchema } from '../../../api-client/account.schema.ts';
import { ApiHttpError, readIdentity } from '../../../api-client/client.ts';
import { readServerApiKey, writeServerApiKey } from '../../api-key-file.ts';
import { withServerMutationLock, writeServerState } from '../../state.ts';
import { createAdmin, generateAdminPassword, resumeOrganization } from '../admin.ts';
import { installChart, type ModelGatewayChartValues } from '../chart.ts';
import { buildModelGatewayConfig } from '../../model-gateway.ts';
import { serverCluster, serverOrigin } from '../names.ts';
import { clearFailedInstallMigration } from './bootstrap.ts';
import { activateGateway, applyActivation } from './controller.ts';
import type { InstallContext, InstallDependencies, InstallState } from './context.ts';
import { preflight } from './preflight.ts';
import {
  checkTrialApparmor,
  provisionCluster,
  publishImages,
  requireControllerPrerequisites,
  resolveGateway,
  startReleasePull,
  startRuntimeDownload,
} from './provision.ts';
import {
  dropStaleGatewayAddress,
  importImage,
  planBootstrap,
  prepareSecrets,
  type PreparedSecrets,
} from './release.ts';

export const serverUp = (
  ...args: Parameters<typeof installServer>
): ReturnType<typeof installServer> => withServerMutationLock(() => installServer(...args));

const bootstrapGateway = (
  { gatewayConfig }: InstallState,
  previous: { address: string | undefined; configRevision: string | undefined },
): ModelGatewayChartValues | undefined =>
  gatewayConfig
    ? {
        ...(previous.address ? { address: previous.address } : {}),
        ...(previous.configRevision ? { configRevision: previous.configRevision } : {}),
      }
    : undefined;

const installBootstrap = async (
  context: InstallContext,
  state: InstallState,
  options: { replaceBootstrap: boolean; modelGateway: ModelGatewayChartValues | undefined },
) => {
  const { run, source, port, target } = context;
  if (options.replaceBootstrap) {
    await clearFailedInstallMigration(run, target);
  }
  await installChart(run, {
    source,
    port,
    tag: state.tag,
    ...(options.replaceBootstrap ? { phase: 'replace' } : {}),
    ...(options.modelGateway ? { modelGateway: options.modelGateway } : {}),
  });
};

const installRelease = async (context: InstallContext, state: InstallState) => {
  const plan = await planBootstrap(context, state);
  const secrets: PreparedSecrets = await prepareSecrets(context, state);
  const current = { ...state, record: secrets.record };
  const previousAddress = context.clusterExists ? current.record.model_gateway_address : undefined;
  if (!plan.resumeController) {
    await installBootstrap(context, current, {
      replaceBootstrap: plan.replaceBootstrap,
      modelGateway: bootstrapGateway(current, {
        address: previousAddress,
        configRevision: secrets.configRevision,
      }),
    });
  }
  const activation = await activateGateway(context, current, {
    resumeController: plan.resumeController,
    address: previousAddress,
    secretCreated: secrets.gatewaySecretCreated,
  });
  return applyActivation(context, current, {
    activation,
    servedConfig: secrets.servedConfig,
    configRevision: secrets.configRevision,
  });
};

const passwordNotShown = [
  'The admin already has a password, and Malm cannot show it again. If you lost it, run malm server reset.',
];

/** Refused for a missing, malformed or refused key (expired, deleted, or a rebuilt database); inactive for a suspended organization. */
const savedKeyState = async (port: number) => {
  const key = await readServerApiKey();
  if (key === undefined || !apiKeySchema.safeParse(key).success) {
    return 'refused';
  }
  try {
    await readIdentity(serverOrigin(port), key);
    return 'accepted';
  } catch (error) {
    if (error instanceof ApiHttpError && error.status === 401) {
      return 'refused';
    }
    if (error instanceof ApiHttpError && error.code === 'ORG_SUSPENDED') {
      return 'inactive';
    }
    throw error;
  }
};

/**
 * The admin and its one printed password, or nothing when the admin already has a
 * sign-in. The organization API key the CLI signs in with is saved before the
 * install is marked ready, so an interrupted run saves a fresh one on the retry.
 */
const createFirstAdmin = async (context: InstallContext) => {
  const { admin: identity, target, run, existing, port } = context;
  // A finished install keeps a key the server still accepts; its password is never shown again.
  const saved =
    existing?.status === 'ready' && existing.admin ? await savedKeyState(port) : 'refused';
  if (saved === 'accepted') {
    return { admin: null, next: [] };
  }
  const password = generateAdminPassword();
  const created = await createAdmin(run, target, { identity, password });
  // The new key is saved first, so a rerun after a failed resume still finds the organization suspended.
  await writeServerApiKey(created.apiKey);
  if (saved === 'inactive') {
    await resumeOrganization(run, target, created.organization.id);
  }
  return created.passwordSet
    ? { admin: { email: identity.email, password }, next: [] }
    : { admin: null, next: passwordNotShown };
};

const finishInstall = async (
  context: InstallContext,
  installed: { record: ServerState; warning: string | undefined },
) => {
  const { target, port } = context;
  const { record, warning } = installed;
  context.progress('admin');
  const first = await createFirstAdmin(context);
  context.progress('profile');
  await writeServerState({ ...record, status: 'ready' });
  return {
    cluster: serverCluster,
    runtime: 'k3d' as const,
    context: target.context,
    origin: serverOrigin(port),
    port,
    profile: 'local' as const,
    admin: first.admin,
    warnings: [
      ...(warning ? [warning] : []),
      ...(record.trial_apparmor_warning ? [record.trial_apparmor_warning] : []),
    ],
    next: first.next,
  };
};

/** The caller holds the local server mutation lock, including during reset. */
export const installServer = async (
  raw: z.input<typeof serverUpOptionsSchema>,
  dependencies: InstallDependencies = {},
) => {
  const context = await preflight(raw, dependencies);
  const gatewayConfig = await resolveGateway(context);
  // A release's API image downloads while the cluster is created.
  const pull = new AbortController();
  const prefetched = startReleasePull(context, pull.signal);
  const cluster = await provisionCluster(context, gatewayConfig).catch((error: unknown) => {
    pull.abort();
    throw error;
  });
  const published = await publishImages(context, {
    record: cluster.record,
    sealRuntime: gatewayConfig !== undefined,
    prefetched,
  });
  await startRuntimeDownload(context.dependencies, published.record);
  const state: InstallState = { ...published, gatewayConfig, apparmor: cluster.apparmor };
  await dropStaleGatewayAddress(state);
  await importImage(context, state.tag);
  return finishInstall(context, await installRelease(context, state));
};

/**
 * Add the model gateway (with no provider route yet) and the trial controller
 * to a ready server, building or pulling the controller and run images first.
 * Each step records its state as `up` does, so a rerun after an interruption
 * converges; the server stays `ready` throughout.
 * The caller holds the local server mutation lock.
 */
export const installController = async (
  record: ServerState,
  dependencies: Omit<InstallDependencies, 'imageTag'>,
) => {
  const context = await preflight(
    {},
    { ...dependencies, ...(record.image_tag ? { imageTag: record.image_tag } : {}) },
  );
  await requireControllerPrerequisites(context);
  const apparmor = await checkTrialApparmor(context);
  const published = await publishImages(context, { record, sealRuntime: true });
  await startRuntimeDownload(context.dependencies, published.record);
  // A server without a recorded tag has just built its API image; import it like `up` does.
  if (record.image_tag === undefined) {
    await importImage(context, published.tag);
  } else {
    context.progress('install');
  }
  const state: InstallState = {
    ...published,
    gatewayConfig: buildModelGatewayConfig({}),
    apparmor,
  };
  const installed = await installRelease(context, state);
  if (installed.warning) {
    context.log(installed.warning);
  }
};
