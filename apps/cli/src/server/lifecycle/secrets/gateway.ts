import { required, serverError } from '../../failures.ts';
import { preparationDnsCidrs, trialAddress } from '../../local-controller.ts';
import { modelGatewayOrigin } from '../../model-gateway.ts';
import { registryHost } from '../../pki.ts';
import type { runProcess } from '../../process.ts';
import {
  agentHost,
  controllerResumeHint,
  gatewayTlsSelector,
  modelGatewayTlsSecretName,
  network,
  preparationAgentHost,
  serverHost,
  serverNamespace,
  serverRelease,
  type ToolTarget,
} from '../names.ts';
import { kubectlContainer } from '../tools.ts';

/** Read the gateway Service's ClusterIP, which the chart cannot derive. */
export const modelGatewayAddress = async (
  run: typeof runProcess,
  target: ToolTarget,
  resumeController: boolean,
): Promise<string> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'service',
      `${serverRelease}-model-gateway`,
      '--output',
      'jsonpath={.spec.clusterIP}',
    ]),
    'MODEL_GATEWAY_QUERY_FAILED',
    `kubectl could not read the address of service/${serverRelease}-model-gateway in namespace ${serverNamespace}.`,
    resumeController
      ? controllerResumeHint
      : 'Check that the gateway was installed, then run malm server up again. The cluster was left running.',
  );
  // Validate now, before the second Helm phase uses it as the controller origin.
  modelGatewayOrigin(result.stdout);
  return result.stdout.trim();
};

export const localTrialAddresses = async (
  run: typeof runProcess,
  target: ToolTarget,
  prepareInPods: boolean,
) => {
  const inspect = async (container: string) => {
    const result = await run([
      'docker',
      'inspect',
      '--format',
      `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
      container,
    ]);
    return trialAddress(result.code, result.stdout, container);
  };
  const apiService = `${serverRelease}-api`;
  const [server, agent, preparationAgent, registry, api, preparationDns] = await Promise.all([
    inspect(serverHost),
    inspect(agentHost),
    inspect(preparationAgentHost),
    inspect(registryHost),
    run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'service',
      apiService,
      '--output',
      'jsonpath={.spec.clusterIP}',
    ]).then((result) => trialAddress(result.code, result.stdout, apiService)),
    // kube-router evaluates egress after DNS Service DNAT, so allow only the
    // ready backend IPs of this Service.
    prepareInPods
      ? run([
          ...kubectlContainer('kube-system', { target }),
          'get',
          'endpointslices.discovery.k8s.io',
          '--selector',
          'kubernetes.io/service-name=kube-dns',
          '--output',
          'jsonpath={range .items[?(@.addressType=="IPv4")]}{range .endpoints[?(@.conditions.ready==true)]}{.addresses[*]}{" "}{end}{end}',
        ]).then((result) => preparationDnsCidrs(result.code, result.stdout))
      : undefined,
  ]);
  return {
    server,
    agent,
    preparationAgent,
    registry,
    api,
    ...(preparationDns ? { preparationDns } : {}),
  };
};

/**
 * Delete the chart-generated gateway TLS Secret so the next upgrade issues a
 * certificate that covers the ClusterIP. The chart keeps an existing Secret on
 * upgrade, so only deleting it makes the SAN take effect. A Secret carrying this
 * release's chart labels is removed; one that does not is refused untouched.
 */
export const reissueModelGatewayTls = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<void> => {
  const listed = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'secret',
      '--selector',
      gatewayTlsSelector,
      '--output',
      'name',
    ]),
    'MODEL_GATEWAY_TLS_QUERY_FAILED',
    'kubectl could not check the model gateway TLS Secret.',
    'Check the cluster connection, then run malm server up again. The cluster was left running.',
  );
  const owned = listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .includes(`secret/${modelGatewayTlsSecretName}`);
  if (!owned) {
    const existing = required(
      await run([
        ...kubectlContainer(serverNamespace, { target }),
        'get',
        'secret',
        modelGatewayTlsSecretName,
        '--ignore-not-found',
        '--output',
        'name',
      ]),
      'MODEL_GATEWAY_TLS_QUERY_FAILED',
      'kubectl could not check the model gateway TLS Secret.',
      'Check the cluster connection, then run malm server up again. The cluster was left running.',
    );
    if (existing.stdout.trim() === '') {
      return;
    }
    throw serverError(
      'MODEL_GATEWAY_TLS_NOT_OWNED',
      `${modelGatewayTlsSecretName} exists but does not carry this release's model gateway labels.`,
      'Inspect it; if it is not yours, remove it or supply your own certificate through modelGateway.tls.existingSecret, then run malm server up again. Nothing else was changed.',
    );
  }
  required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'delete',
      'secret',
      '--ignore-not-found',
      modelGatewayTlsSecretName,
    ]),
    'MODEL_GATEWAY_TLS_DELETE_FAILED',
    'The model gateway TLS Secret could not be reissued.',
    'Check the cluster connection, then run malm server up again. The cluster was left running.',
  );
};
