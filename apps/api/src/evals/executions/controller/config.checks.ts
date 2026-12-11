import type { z } from 'zod';
import type { ExecutionControllerConfig } from './config.schema.ts';

type Check = (config: ExecutionControllerConfig, context: z.RefinementCtx) => void;

const checkLocalInstall: Check = (config, context) => {
  const rehearsal = config.CONTROLLER_REHEARSAL === '1';
  const localInstall = config.CONTROLLER_LOCAL_INSTALL === '1';
  if (localInstall && rehearsal) {
    context.addIssue({
      code: 'custom',
      path: ['CONTROLLER_LOCAL_INSTALL'],
      message:
        'CONTROLLER_LOCAL_INSTALL=1 and CONTROLLER_REHEARSAL=1 are different install modes; set only one.',
    });
  }
  if (localInstall && config.CONTROLLER_KUBECONFIG) {
    context.addIssue({
      code: 'custom',
      path: ['CONTROLLER_LOCAL_INSTALL'],
      message:
        'CONTROLLER_LOCAL_INSTALL=1 is refused with CONTROLLER_KUBECONFIG; a local install runs its controller in the cluster with its service account, not as a host controller.',
    });
  }
};

const checkTrialIsolation: Check = (config, context) => {
  const rehearsal = config.CONTROLLER_REHEARSAL === '1';
  const localInstall = config.CONTROLLER_LOCAL_INSTALL === '1';
  if (!config.CONTROLLER_KUBE_API_EGRESS.length) {
    context.addIssue({
      code: 'custom',
      path: ['CONTROLLER_KUBE_API_EGRESS'],
      message:
        'Pod child execution requires CONTROLLER_KUBE_API_EGRESS for its online kinds, as a CIDR and TCP port list (172.18.0.0/16:6443 on k3d).',
    });
  }
  if (config.CONTROLLER_TRIAL_APPARMOR === 'local-unavailable' && !rehearsal && !localInstall) {
    context.addIssue({
      code: 'custom',
      path: ['CONTROLLER_TRIAL_APPARMOR'],
      message:
        'CONTROLLER_TRIAL_APPARMOR=local-unavailable requires CONTROLLER_REHEARSAL=1 or CONTROLLER_LOCAL_INSTALL=1; every other install must use required.',
    });
  }
};

const checkComputeImage: Check = (config, context) => {
  const rehearsal = config.CONTROLLER_REHEARSAL === '1';
  const registryHost = config.CONTROLLER_REGISTRY_ENDPOINT
    ? URL.parse(config.CONTROLLER_REGISTRY_ENDPOINT)?.host
    : undefined;
  if (
    config.CONTROLLER_COMPUTE_IMAGE &&
    !rehearsal &&
    (!registryHost ||
      !config.CONTROLLER_COMPUTE_IMAGE.startsWith(`${registryHost}/malm/eval/compute@sha256:`))
  ) {
    context.addIssue({
      code: 'custom',
      path: ['CONTROLLER_COMPUTE_IMAGE'],
      message:
        'Outside rehearsal, CONTROLLER_COMPUTE_IMAGE must be the sealed compute image by digest from CONTROLLER_REGISTRY_ENDPOINT (<registry host>/malm/eval/compute@sha256:…).',
    });
  }
};

const checkModelGateway: Check = (config, context) => {
  if (Boolean(config.CONTROLLER_MODEL_BASE_URL) !== Boolean(config.CONTROLLER_MODEL_CA_FILE)) {
    context.addIssue({
      code: 'custom',
      message:
        'Private model access requires its complete HTTPS origin and public trust certificate.',
    });
  }
  if (config.CONTROLLER_MODEL_GATEWAY_NAMESPACE && !config.CONTROLLER_MODEL_BASE_URL) {
    context.addIssue({
      code: 'custom',
      path: ['CONTROLLER_MODEL_GATEWAY_NAMESPACE'],
      message:
        'CONTROLLER_MODEL_GATEWAY_NAMESPACE requires CONTROLLER_MODEL_BASE_URL for the gateway origin.',
    });
  }
};

const rehearsalModelIncomplete = (config: ExecutionControllerConfig) =>
  !config.CONTROLLER_REHEARSAL_INPUTS ||
  (!config.CONTROLLER_MODEL_BASE_URL &&
    (!config.CONTROLLER_REHEARSAL_MODEL_URL || !config.CONTROLLER_REHEARSAL_MODEL_KEY));

const installModelIncomplete = (config: ExecutionControllerConfig) =>
  !config.CONTROLLER_PROTECTED_ADDRESSES.length ||
  !config.CONTROLLER_MODEL_BASE_URL ||
  !config.CONTROLLER_MODEL_CA_FILE ||
  config.CONTROLLER_NAMESPACE === 'malm-rehearsal';

const checkInstallModel: Check = (config, context) => {
  if (config.CONTROLLER_REHEARSAL === '1') {
    if (rehearsalModelIncomplete(config)) {
      context.addIssue({
        code: 'custom',
        message:
          'Use the complete isolated rehearsal configuration or the private TLS model gateway and a production trial namespace.',
      });
    }
  } else if (installModelIncomplete(config)) {
    context.addIssue({
      code: 'custom',
      message:
        'A local install requires the private TLS model gateway (CONTROLLER_MODEL_BASE_URL and CONTROLLER_MODEL_CA_FILE), CONTROLLER_PROTECTED_ADDRESSES and a trial namespace other than malm-rehearsal.',
    });
  }
};

const checkControllerAccess: Check = (config, context) => {
  if (
    Buffer.byteLength(config.CONTROLLER_STATE_DIRECTORY + '/sockets/' + '0'.repeat(24) + '.sock') >
    100
  ) {
    context.addIssue({
      code: 'custom',
      path: ['CONTROLLER_STATE_DIRECTORY'],
      message:
        'CONTROLLER_STATE_DIRECTORY exceeds the 100-byte runtime Unix socket path bound; mount state at a shorter path.',
    });
  }
  if (!config.CONTROLLER_CHILD_KUBECONFIG && !config.CONTROLLER_CHILD_TOKEN_FILE) {
    context.addIssue({
      code: 'custom',
      path: ['CONTROLLER_CHILD_KUBECONFIG'],
      message:
        'Set CONTROLLER_CHILD_KUBECONFIG on a host or CONTROLLER_CHILD_TOKEN_FILE for a pod-scoped child kubeconfig.',
    });
  }
};

const checkRegistry: Check = (config, context) => {
  const registry = [
    config.CONTROLLER_REGISTRY_ENDPOINT,
    config.CONTROLLER_REGISTRY_CA_FILE,
    config.CONTROLLER_REGISTRY_CERT_FILE,
    config.CONTROLLER_REGISTRY_KEY_FILE,
  ];
  if (
    (registry.some(Boolean) && !registry.every(Boolean)) ||
    (config.CONTROLLER_ADMISSION_ENABLED === '1' && !registry.every(Boolean))
  ) {
    context.addIssue({
      code: 'custom',
      message: 'New admissions require the complete private registry configuration.',
    });
  }
};

/** Cross-field controller configuration rules, in the order their issues are reported. */
export const executionControllerConfigChecks = [
  checkLocalInstall,
  checkTrialIsolation,
  checkComputeImage,
  checkModelGateway,
  checkInstallModel,
  checkControllerAccess,
  checkRegistry,
];
