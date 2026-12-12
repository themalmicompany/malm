import { parseJson } from '@malm/contracts';
import type { CliError } from '../../errors.ts';
import { required, serverError } from '../failures.ts';
import { registryHost } from '../pki.ts';
import type { runProcess } from '../process.ts';
import {
  createdRegistrySchema,
  dockerContainerIdSchema,
  type K3dServerState,
} from '../server.schema.ts';
import { network, ownershipLabel, ownershipValue, serverHost } from './names.ts';

const dockerUnavailable = (): CliError =>
  serverError(
    'DOCKER_UNAVAILABLE',
    'Docker is not available.',
    'Install Docker and start it, then retry `malm server up`.',
  );

export const dockerMemoryBytes = async (run: typeof runProcess): Promise<number> => {
  let result: Awaited<ReturnType<typeof runProcess>>;
  try {
    result = await run(['docker', 'info', '--format', '{{.MemTotal}}']);
  } catch {
    throw dockerUnavailable();
  }
  if (result.code !== 0) {
    throw dockerUnavailable();
  }
  const bytes = Number(result.stdout.trim());
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw dockerUnavailable();
  }
  return bytes;
};

export const dockerHasApparmor = async (run: typeof runProcess): Promise<boolean> => {
  const result = await run([
    'docker',
    'info',
    '--format',
    '{{range .SecurityOptions}}{{println .}}{{end}}',
  ]);
  if (result.code !== 0) {
    throw dockerUnavailable();
  }
  return result.stdout
    .split('\n')
    .some((option) => option.trim().split(',')[0] === 'name=apparmor');
};

export const inspectContainer = async (
  run: typeof runProcess,
  name: string,
  format: string,
): Promise<string | undefined> => {
  let result: Awaited<ReturnType<typeof runProcess>>;
  try {
    result = await run(['docker', 'inspect', '--format', format, '--type=container', name]);
  } catch {
    throw dockerUnavailable();
  }
  const error = result.stderr.trim().replace(/^Error(?: response from daemon)?: /u, '');
  if (result.code === 1 && error === `No such container: ${name}`) {
    return undefined;
  }
  return required(
    result,
    'DOCKER_UNAVAILABLE',
    `Docker could not inspect the container ${name}.`,
    'Check that Docker is running and that the current Docker context is accessible, then retry.',
  ).stdout.trim();
};

/** The container's Docker state, or undefined when Docker confirms absence. */
export const containerStatus = (run: typeof runProcess, name: string) =>
  inspectContainer(run, name, '{{.State.Status}}');

export const containerLabel = (run: typeof runProcess, name: string) =>
  inspectContainer(run, name, `{{index .Config.Labels "${ownershipLabel}"}}`);

export const registryContainerId = async (run: typeof runProcess): Promise<string | undefined> => {
  const id = await inspectContainer(run, registryHost, '{{.Id}}');
  if (id !== undefined && !dockerContainerIdSchema.safeParse(id).success) {
    throw serverError(
      'DOCKER_UNAVAILABLE',
      `Docker returned an invalid container ID for ${registryHost}.`,
      'Check the current Docker context and retry.',
    );
  }
  return id;
};

/** A Docker network's k3d app label and how many containers are attached, or undefined when absent. */
const inspectNetwork = async (
  run: typeof runProcess,
  name: string,
): Promise<{ app: string; containers: number } | undefined> => {
  let result: Awaited<ReturnType<typeof runProcess>>;
  try {
    result = await run([
      'docker',
      'network',
      'inspect',
      '--format',
      '{{with .Labels}}{{index . "app"}}{{end}}|{{len .Containers}}',
      name,
    ]);
  } catch {
    throw dockerUnavailable();
  }
  const error = result.stderr.trim().replace(/^Error(?: response from daemon)?: /u, '');
  if (
    result.code === 1 &&
    (error === `network ${name} not found` || error === `No such network: ${name}`)
  ) {
    return undefined;
  }
  const output = required(
    result,
    'DOCKER_UNAVAILABLE',
    `Docker could not inspect the network ${name}.`,
    'Check that Docker is running and that the current Docker context is accessible, then retry.',
  ).stdout.trim();
  const [app, containers] = output.split('|');
  if (app === undefined || containers === undefined || !/^\d+$/u.test(containers)) {
    throw serverError(
      'DOCKER_UNAVAILABLE',
      `Docker returned an unreadable inspection for the network ${name}.`,
      'Check the current Docker context and retry.',
    );
  }
  return { app, containers: Number(containers) };
};

/**
 * Remove the k3d network after the cluster and the owned registry are gone.
 * k3d keeps the network while the registry is still attached, so this runs
 * last and never removes a network that has containers or another owner.
 */
export const removeOwnedNetwork = async (
  run: typeof runProcess,
  warnings: string[],
): Promise<void> => {
  const inspected = await inspectNetwork(run, network);
  if (inspected === undefined) {
    return;
  }
  if (inspected.app !== 'k3d') {
    warnings.push(`The Docker network ${network} is not owned by k3d; it was left untouched.`);
    return;
  }
  if (inspected.containers > 0) {
    warnings.push(
      `The Docker network ${network} still has ${String(inspected.containers)} attached container${
        inspected.containers === 1 ? '' : 's'
      }; it was left untouched.`,
    );
    return;
  }
  required(
    await run(['docker', 'network', 'rm', network]),
    'NETWORK_DELETE_FAILED',
    'The k3d Docker network could not be deleted.',
    'Check Docker, then run malm server down again.',
  );
};

export const assertRegistryIdentity = async (
  run: typeof runProcess,
  state: K3dServerState | undefined,
): Promise<void> => {
  const id = await registryContainerId(run);
  if (id === undefined || !state?.registry_created || id !== state.registry_container_id) {
    throw serverError(
      'REGISTRY_EXISTS',
      `Malm could not verify ${registryHost} against the local server record.`,
      id === undefined
        ? 'Check the current Docker context and run malm server up to restore the registry.'
        : 'Review the registry in Docker. Malm reuses only the registry recorded by server up.',
    );
  }
};

export const createdRegistryId = async (
  run: typeof runProcess,
  mounts: string[],
): Promise<string> => {
  // k3d 5.9.0 forwards --volume to HostConfig.Binds and reports only the name.
  // Read the ID and binds, including the per-create marker, from one Docker snapshot.
  const snapshot = await inspectContainer(
    run,
    registryHost,
    '{"id":{{json .Id}},"binds":{{json .HostConfig.Binds}}}',
  );
  if (snapshot !== undefined) {
    try {
      const { id, binds } = createdRegistrySchema.parse(parseJson(snapshot));
      if (binds?.length === mounts.length && mounts.every((mount) => binds.includes(mount))) {
        return id;
      }
    } catch {
      // An invalid inspection cannot establish ownership.
    }
  }
  throw serverError(
    'REGISTRY_CREATE_FAILED',
    `Docker could not verify the registry mounts for ${registryHost} after k3d created it.`,
    'Check the registry in Docker before retrying. Malm did not record a registry container ID.',
  );
};

export const containerExists = async (run: typeof runProcess, name: string): Promise<boolean> =>
  (await containerStatus(run, name)) !== undefined;

/** Ownership lives on the server container's Docker labels, not on a state file. */
export const clusterOwned = async (run: typeof runProcess): Promise<boolean> =>
  (await containerLabel(run, serverHost)) === ownershipValue;
