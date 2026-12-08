import type { z } from 'zod';
import type { serverUpOptionsSchema, ServerState } from '../../server.schema.ts';
import { withServerMutationLock, writeServerState } from '../../state.ts';
import { createAdmin } from '../admin.ts';
import { installChart, type ModelGatewayChartValues } from '../chart.ts';
import { serverCluster, serverOrigin } from '../names.ts';
import { clearFailedInstallMigration } from './bootstrap.ts';
import { activateGateway, applyActivation } from './controller.ts';
import type { InstallContext, InstallDependencies, InstallState } from './context.ts';
import { preflight } from './preflight.ts';
import { provisionCluster, publishImages, resolveGateway } from './provision.ts';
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

const nextSteps = (created: boolean, record: ServerState) => {
  if (created) {
    return ['Open the set-password link once, then sign in with malm login.'];
  }
  return record.admin
    ? [
        'The first admin is already recorded: sign in with malm login. If its creation never finished, run malm server up again with --admin-email, --admin-name and --admin-org.',
      ]
    : [
        'Create the first admin with malm server up --admin-email you@example.com --admin-name "Your Name" --admin-org "Your Organization", then sign in with malm login.',
      ];
};

const finishInstall = async (
  context: InstallContext,
  installed: { record: ServerState; warning: string | undefined },
) => {
  const { admin, target, port } = context;
  const { record, warning } = installed;
  context.progress('admin');
  const created = admin ? await createAdmin(context.run, target, admin) : undefined;
  context.progress('profile');
  await writeServerState({ ...record, status: 'ready' });
  return {
    cluster: serverCluster,
    runtime: 'k3d' as const,
    context: target.context,
    origin: serverOrigin(port),
    port,
    profile: 'local' as const,
    admin:
      created && admin ? { email: admin.email, set_password_url: created.setPasswordUrl } : null,
    warnings: [
      ...(warning ? [warning] : []),
      ...(record.trial_apparmor_warning ? [record.trial_apparmor_warning] : []),
    ],
    next: nextSteps(created !== undefined, record),
  };
};

/** The caller holds the local server mutation lock, including during reset. */
export const installServer = async (
  raw: z.input<typeof serverUpOptionsSchema>,
  dependencies: InstallDependencies = {},
) => {
  const context = await preflight(raw, dependencies);
  const gatewayConfig = await resolveGateway(context);
  const cluster = await provisionCluster(context, gatewayConfig);
  const published = await publishImages(context, {
    record: cluster.record,
    sealRuntime: gatewayConfig !== undefined,
  });
  const state: InstallState = { ...published, gatewayConfig, apparmor: cluster.apparmor };
  await dropStaleGatewayAddress(state);
  await importImage(context, state.tag);
  return finishInstall(context, await installRelease(context, state));
};
