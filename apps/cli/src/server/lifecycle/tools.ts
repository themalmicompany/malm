import { parseJson } from '@malm/contracts';
import { redactToolOutput, required, serverError } from '../failures.ts';
import { k3dImage, helmImage, k3sImage, kubectlEntrypoint } from '../images.ts';
import type { runProcess } from '../process.ts';
import { controllerDeploymentSchema, helmReleaseListSchema } from '../server.schema.ts';
import {
  k3dTarget,
  kubeconfigMount,
  network,
  serverNamespace,
  serverRelease,
  trialNamespaceDefault,
  type ToolTarget,
} from './names.ts';

/** `docker run` with the daemon socket and any host files k3d itself must read. */
export const k3d = (
  run: typeof runProcess,
  options: { args: string[]; socket: string; mounts?: string[] },
) =>
  run([
    'docker',
    'run',
    '--rm',
    '--volume',
    `${options.socket}:/var/run/docker.sock`,
    ...(options.mounts ?? []).flatMap((mount) => ['--volume', mount]),
    k3dImage,
    ...options.args,
  ]);

/** The k3s image's kubectl with an explicit kubeconfig and context. */
export const kubectlContainer = (
  namespace: string = serverNamespace,
  options: { init?: boolean; name?: string; stdin?: boolean; target?: ToolTarget } = {},
): string[] => {
  const target = options.target ?? k3dTarget();
  return [
    'docker',
    'run',
    '--rm',
    ...(options.init ? ['--init'] : []),
    ...(options.stdin ? ['-i'] : []),
    ...(options.name ? ['--name', options.name] : []),
    '--network',
    network,
    '--volume',
    `${target.kubeconfig}:${kubeconfigMount}:ro`,
    '--entrypoint',
    kubectlEntrypoint,
    k3sImage,
    '--kubeconfig',
    kubeconfigMount,
    '--context',
    target.context,
    '--namespace',
    namespace,
  ];
};

/** The pinned Helm image with an explicit kubeconfig and kube context. */
export const helmContainer = (
  target: ToolTarget = k3dTarget(),
  options: { chart?: string } = {},
): string[] => [
  'docker',
  'run',
  '--rm',
  '--network',
  network,
  '--volume',
  `${target.kubeconfig}:${kubeconfigMount}:ro`,
  ...(options.chart ? ['--volume', `${options.chart}:/chart:ro`] : []),
  helmImage,
  '--kubeconfig',
  kubeconfigMount,
  '--kube-context',
  target.context,
];

/** `helm list --all` through the runtime's tool target. */
export const listHelmReleases = async (run: typeof runProcess, target: ToolTarget) => {
  const result = required(
    await run([
      ...helmContainer(target),
      'list',
      '--namespace',
      serverNamespace,
      '--output',
      'json',
      '--all',
    ]),
    'HELM_STATUS_FAILED',
    'Helm could not report the local release.',
    'Check Docker and the cluster connection, then run malm server status again.',
  );
  try {
    return helmReleaseListSchema.parse(parseJson(result.stdout));
  } catch {
    throw serverError(
      'HELM_STATUS_INVALID',
      'Helm returned release data this CLI cannot read.',
      'Check the pinned Helm version in this CLI, then run malm server status again.',
    );
  }
};

/** The trial namespace the recorded controller writes to; no current context is read. */
export const controllerNamespace = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<string> => {
  const result = await run([
    ...kubectlContainer(serverNamespace, { target }),
    'get',
    'deployment',
    `${serverRelease}-controller`,
    '--output',
    'json',
  ]);
  if (result.code !== 0) {
    if (/(?:NotFound|not found)/u.test(result.stderr)) {
      throw serverError(
        'CONTROLLER_NOT_ENABLED',
        'This local Malm server did not enable the trial controller.',
        'Trial pods only exist with the controller. Run malm server up from a checkout that enables it, or use malm server logs api to inspect the API.',
      );
    }
    const stderr = redactToolOutput(result.stderr);
    throw serverError(
      'CONTROLLER_QUERY_FAILED',
      'kubectl could not read the controller deployment.',
      'Check the cluster connection, then run malm server logs trial again.',
      stderr ? { stderr } : {},
    );
  }
  try {
    const deployment = controllerDeploymentSchema.parse(parseJson(result.stdout));
    const environment = deployment.spec.template.spec.containers.flatMap(
      (container) => container.env ?? [],
    );
    const value = (name: string) => environment.find((entry) => entry.name === name)?.value;
    if (value('CONTROLLER_REHEARSAL') === '1') {
      return 'malm-rehearsal';
    }
    return value('CONTROLLER_NAMESPACE') ?? trialNamespaceDefault;
  } catch {
    throw serverError(
      'CONTROLLER_QUERY_INVALID',
      'kubectl returned controller data this CLI cannot read.',
      'Check the pinned kubectl version in this CLI, then run malm server logs trial again.',
    );
  }
};

export const serverNamespaceExists = async (
  run: typeof runProcess,
  target: ToolTarget,
  namespace: string = serverNamespace,
): Promise<boolean> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'namespace',
      namespace,
      '--ignore-not-found',
      '--output',
      'name',
    ]),
    'NAMESPACE_QUERY_FAILED',
    `kubectl could not check the ${namespace} namespace.`,
    'Check the kubeconfig and the cluster connection, then retry.',
  );
  return result.stdout.trim() !== '';
};

export const createServerNamespace = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<void> => {
  required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'create',
      'namespace',
      serverNamespace,
    ]),
    'NAMESPACE_CREATE_FAILED',
    'The malm namespace could not be created.',
    'Check that the context may create namespaces, then run malm server up again. Nothing was installed.',
  );
};
