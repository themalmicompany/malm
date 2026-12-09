import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import { CliError } from '../../../errors.ts';
import { serverError } from '../../failures.ts';
import {
  dockerSocketPath,
  hostPlatform,
  lowMemoryHint,
  type HostPlatform,
} from '../../platform.ts';
import { isLoopbackPortInUse } from '../../ports.ts';
import { registryHost, serverPkiIsValid } from '../../pki.ts';
import { runProcess } from '../../process.ts';
import { serverUpOptionsSchema } from '../../server.schema.ts';
import { enginePlatformImages, readServerImages, releaseSource } from '../../server-images.ts';
import { requireServerSource } from '../../source.ts';
import { readServerState } from '../../state.ts';
import { serverAdminFor } from '../admin.ts';
import { assertPortFree } from '../cluster.ts';
import {
  assertRegistryIdentity,
  clusterOwned,
  containerExists,
  dockerMemoryBytes,
} from '../docker.ts';
import { assertClusterNodesHealthy } from '../node-health.ts';
import {
  k3dApiPort,
  k3dTarget,
  minimumDockerMemoryBytes,
  registryPort,
  serverHost,
} from '../names.ts';
import type { InstallContext, InstallDependencies } from './context.ts';

const parseOptions = (raw: z.input<typeof serverUpOptionsSchema>) => {
  const options = serverUpOptionsSchema.parse(raw);
  if (options.runtime !== undefined && options.runtime !== 'k3d') {
    throw new CliError({
      code: 'RUNTIME_UNSUPPORTED',
      message: 'malm server up supports only the k3d runtime.',
      hint: 'Run `malm server up` without --runtime; it installs the local server on Docker with k3d.',
      exitCode: 2,
    });
  }
  return options;
};

const assertDockerMemory = async (run: typeof runProcess, platform: HostPlatform) => {
  const memory = await dockerMemoryBytes(run);
  if (memory < minimumDockerMemoryBytes) {
    throw serverError(
      'LOW_MEMORY',
      `Docker reports ${(memory / 1024 ** 3).toFixed(1)} GiB of memory; the local cluster needs at least 6 GiB.`,
      lowMemoryHint(platform.platform),
      { available_bytes: memory, minimum_bytes: minimumDockerMemoryBytes },
    );
  }
};

/** A release bundles its image digests; a source checkout builds instead. */
const releasedImages = async (run: typeof runProcess, packageRoot: string | undefined) => {
  const bundled = packageRoot ? await readServerImages(packageRoot) : undefined;
  return bundled ? await enginePlatformImages(run, bundled) : undefined;
};

const assertClusterUsable = async (
  run: typeof runProcess,
  clusterExists: boolean,
  sleep: (ms: number) => Promise<unknown>,
) => {
  if (!clusterExists) {
    return;
  }
  if (!(await clusterOwned(run))) {
    throw serverError(
      'CLUSTER_EXISTS',
      'A k3d cluster named malm already exists but this CLI did not create it.',
      'Remove it with Docker (for example docker rm -f k3d-malm-server-0) if you no longer need it, then retry. This command will not delete a cluster it does not own.',
    );
  }
  await assertClusterNodesHealthy(run, sleep);
};

const assertRegistryOwned = ({ registryExists, existing }: InstallContext) => {
  if (registryExists && existing?.registry_created !== true) {
    throw serverError(
      'REGISTRY_EXISTS',
      'A k3d registry named malm-registry already exists but this CLI did not create it.',
      'Remove it with Docker (for example docker rm -f k3d-malm-registry) if you no longer need it, then retry. This command will not adopt a registry it does not own.',
    );
  }
};

// Without a record this CLI cannot prove it owns the survivors; refuse before the build.
const assertRecordExists = ({ clusterExists, registryExists, existing }: InstallContext) => {
  if ((clusterExists || registryExists) && existing === undefined) {
    throw serverError(
      'SERVER_STATE_INVALID',
      'The local cluster or registry exists but this CLI has no record of it.',
      'Run malm server down, then malm server up.',
    );
  }
};

// The cluster and the registry hold this CA (the registry reads its mounted
// certificates only at start), so a record that owns it without the files
// means the next install would trust a new CA they never see. Refuse before
// the build and let `down` remove what still uses the old one.
const assertPkiPresent = async ({ clusterExists, registryExists, existing }: InstallContext) => {
  if (!(clusterExists || registryExists) || existing?.pki_created !== true) {
    return;
  }
  if (!(await serverPkiIsValid())) {
    throw serverError(
      'REGISTRY_PKI_MISSING',
      'The local server record says this CLI created the registry certificate authority, but its files are missing, incomplete or no longer valid.',
      'The cluster or registry still uses the certificate authority that is gone. Run malm server down, then malm server up.',
    );
  }
};

const assertPortUnchanged = ({ existing, clusterExists, options }: InstallContext) => {
  if (existing && clusterExists && options.portExplicit && existing.port !== options.port) {
    throw serverError(
      'PORT_MISMATCH',
      `The local cluster already publishes 127.0.0.1:${String(existing.port)}.`,
      'Run malm server down, then malm server up with the new port.',
      { current_port: existing.port, requested_port: options.port },
    );
  }
};

const assertPortsFree = async ({
  dependencies,
  clusterExists,
  registryExists,
  port,
}: InstallContext) => {
  const portInUse = dependencies.portInUse ?? isLoopbackPortInUse;
  if (!clusterExists) {
    await assertPortFree({ portInUse, role: 'api', value: port, port });
    await assertPortFree({ portInUse, role: 'k3d-api', value: k3dApiPort, port });
  }
  if (!registryExists) {
    await assertPortFree({ portInUse, role: 'registry', value: registryPort, port });
  }
};

const assertRecordMatches = async (context: InstallContext) => {
  assertRegistryOwned(context);
  assertRecordExists(context);
  if (context.registryExists) {
    await assertRegistryIdentity(context.run, context.existing);
  }
  await assertPkiPresent(context);
  assertPortUnchanged(context);
};

const resolveSource = async (
  options: z.infer<typeof serverUpOptionsSchema>,
  dependencies: InstallDependencies,
) =>
  (await releaseSource(options.source, dependencies.packageRoot)) ??
  (await requireServerSource(options.source, dependencies.cwd));

/** `step` falls back to `log`, so a caller without a spinner still sees each sub-step. */
const textOutputs = (dependencies: InstallDependencies) => {
  const log = dependencies.log ?? (() => undefined);
  return { log, step: dependencies.step ?? log };
};

/** Validate the request and the existing local server before any build or cluster work. */
export const preflight = async (
  raw: z.input<typeof serverUpOptionsSchema>,
  dependencies: InstallDependencies,
): Promise<InstallContext> => {
  const run = dependencies.run ?? runProcess;
  const progress = dependencies.progress ?? (() => undefined);
  const platform = dependencies.platform ?? hostPlatform();
  const options = parseOptions(raw);
  progress('preflight');
  const source = await resolveSource(options, dependencies);
  const existing = await readServerState();
  const admin = serverAdminFor(existing);
  await assertDockerMemory(run, platform);
  const released = await releasedImages(run, dependencies.packageRoot);
  // A recorded port wins unless the user names a new one; checks use the same port.
  const port = existing && !options.portExplicit ? existing.port : options.port;
  const clusterExists = await containerExists(run, serverHost);
  await assertClusterUsable(run, clusterExists, dependencies.sleep ?? delay);
  const registryExists = await containerExists(run, registryHost);
  const context: InstallContext = {
    run,
    dependencies,
    progress,
    ...textOutputs(dependencies),
    options,
    admin,
    source,
    existing,
    port,
    socket: dockerSocketPath(platform.platform),
    target: k3dTarget(),
    clusterExists,
    registryExists,
    released,
  };
  await assertRecordMatches(context);
  await assertPortsFree(context);
  return context;
};
