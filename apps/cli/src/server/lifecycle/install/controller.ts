import { randomUUID } from 'node:crypto';
import { claudePlanModels, claudePlanSecretExists } from '../../../ai-providers/plan-secret.ts';
import { localControllerValues } from '../../local-controller.ts';
import type { ModelGatewayConfig } from '../../model-gateway.ts';
import type { K3dServerState } from '../../server.schema.ts';
import { writeServerState } from '../../state.ts';
import { installChart } from '../chart.ts';
import {
  localTrialAddresses,
  modelGatewayAddress,
  reissueModelGatewayTls,
} from '../secrets/gateway.ts';
import type { InstallContext, InstallState } from './context.ts';

type Controller = NonNullable<Parameters<typeof localControllerValues>[0]['controller']>;

export type GatewayActivation = {
  record: K3dServerState;
  gatewayAddress: string | undefined;
  controller: Controller | undefined;
};

const buildController = async (
  { run, target }: InstallContext,
  { record, apparmor }: InstallState,
): Promise<Controller | undefined> => {
  if (!apparmor) {
    return undefined;
  }
  return {
    id: record.controller_id ?? randomUUID(),
    apparmor: apparmor.mode,
    addresses: await localTrialAddresses(
      run,
      target,
      record.controller_images?.builder !== undefined,
    ),
  };
};

/** Persist the owner ID before Helm can create the retained state volume. */
const recordController = async (
  { record, apparmor }: InstallState,
  controller: Controller,
  gatewayAddress: string,
): Promise<K3dServerState> => {
  const updated: K3dServerState = {
    ...record,
    controller_id: controller.id,
    trial_apparmor: controller.apparmor,
    model_gateway_address: gatewayAddress,
  };
  if (apparmor?.mode === 'local-unavailable') {
    updated.trial_apparmor_warning = apparmor.warning;
  } else {
    delete updated.trial_apparmor_warning;
  }
  await writeServerState(updated);
  return updated;
};

/**
 * Read the gateway Service's address and pin the controller to it. The
 * controller needs the Service's IPv4 ClusterIP, which only exists after the
 * first install, so the second phase pins it as baseUrl and cert SAN.
 */
export const activateGateway = async (
  context: InstallContext,
  state: InstallState,
  previous: { resumeController: boolean; address: string | undefined; secretCreated: boolean },
): Promise<GatewayActivation> => {
  const { run, target } = context;
  if (!state.gatewayConfig) {
    return { record: state.record, gatewayAddress: undefined, controller: undefined };
  }
  const gatewayAddress = await modelGatewayAddress(run, target, previous.resumeController);
  const controller = await buildController(context, state);
  if (previous.secretCreated || previous.address !== gatewayAddress) {
    // The chart keeps the certificate it generated on upgrade, so the SAN only
    // reaches it after the Secret is deleted and the upgrade issues a new one.
    await reissueModelGatewayTls(run, target);
  }
  const record = controller
    ? await recordController(state, controller, gatewayAddress)
    : state.record;
  return { record, gatewayAddress, controller };
};

const recordGatewayAddress = async (record: K3dServerState, gatewayAddress: string) => {
  if (record.model_gateway_address === gatewayAddress) {
    return record;
  }
  const updated = { ...record, model_gateway_address: gatewayAddress };
  await writeServerState(updated);
  return updated;
};

const clearGatewayRecord = async (record: K3dServerState) => {
  if (record.model_gateway_address === undefined && record.trial_apparmor === undefined) {
    return;
  }
  delete record.model_gateway_address;
  delete record.trial_apparmor;
  delete record.trial_apparmor_warning;
  await writeServerState(record);
};

const controllerActivation = (
  record: K3dServerState,
  served: { activation: GatewayActivation; servedConfig: ModelGatewayConfig | undefined },
  planModels: readonly string[],
) => {
  const providerModels =
    served.servedConfig?.providers.flatMap((route) => route.allowedModels) ?? [];
  const { gatewayAddress, controller } = served.activation;
  return localControllerValues({
    images: record.controller_images,
    gatewayAddress,
    // A Claude plan's models are served but never reviewed, as in `ai-providers add`.
    models: [...new Set([...providerModels, ...planModels])],
    reviewModels: providerModels,
    ...(controller ? { controller } : {}),
  });
};

/** The second install phase: enable the controller once the gateway address is known. */
export const applyActivation = async (
  context: InstallContext,
  state: InstallState,
  served: {
    activation: GatewayActivation;
    servedConfig: ModelGatewayConfig | undefined;
    configRevision: string | undefined;
  },
): Promise<{ record: K3dServerState; warning: string | undefined }> => {
  const { record, gatewayAddress } = served.activation;
  const planModels =
    gatewayAddress && (await claudePlanSecretExists(context.run)) ? claudePlanModels : [];
  const activation = controllerActivation(record, served, planModels);
  if (!gatewayAddress) {
    await clearGatewayRecord(record);
    return { record, warning: activation.warning };
  }
  await installChart(context.run, {
    source: context.source,
    port: context.port,
    tag: state.tag,
    phase: 'upgrade',
    modelGateway: {
      address: gatewayAddress,
      ...(served.configRevision ? { configRevision: served.configRevision } : {}),
    },
    controllerValues: activation.values,
  });
  return {
    record: await recordGatewayAddress(record, gatewayAddress),
    warning: activation.warning,
  };
};
