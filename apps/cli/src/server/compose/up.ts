import type { z } from 'zod';
import { redactToolOutput, serverError } from '../failures.ts';
import type { ServerAdminIdentity } from '../lifecycle/admin.ts';
import { serverAdminFor } from '../lifecycle/admin.ts';
import type { ComposeServerState, serverUpOptionsSchema } from '../server.schema.ts';
import { malmHome, withServerMutationLock, writeServerState } from '../state.ts';
import { ensureFirstAdmin } from './admin.ts';
import type { ComposeEnv, ComposeService } from './compose.schema.ts';
import { writeComposeProject } from './files.ts';
import type { ComposeImages } from './images.ts';
import { preflight } from './preflight.ts';
import type { ComposeContext } from './preflight.ts';
import { composeArgv, composeDirectory } from './project.ts';
import { composeProcess, listComposeServices, waitForApi } from './services.ts';
import { secretsFor } from './settings.ts';

export type ComposeUpResult = {
  origin: string;
  port: number;
  runtime: 'compose';
  directory: string;
  profile: 'local';
  admin: { email: string; password: string } | null;
  warnings: string[];
  next: string[];
};

/**
 * Said on every `up`, because the controller mounts the user's Docker socket:
 * whatever runs in a trial reaches the same daemon as the user's own containers.
 */
export const dockerControlWarning =
  'The trial controller controls the Docker daemon on this machine, so a trial can reach everything else running there. Run evaluations of code you do not trust on a hosted sandbox provider instead.';

const oneShotServices = new Set(['migrate', 'database-roles', 'controller-state']);

const migratorUrl = (password: string): string =>
  `postgresql://malm_migrator:${password}@postgresql:5432/malm`;

/** The project values: the resolved images, this machine's paths, and the kept secrets. */
export const environmentFor = (context: ComposeContext, images: ComposeImages): ComposeEnv => {
  const secrets = secretsFor(context.previousEnv);
  return {
    MALM_API_IMAGE: images.api,
    MALM_CONTROLLER_IMAGE: images.controller,
    MALM_COMPUTE_IMAGE: images.compute,
    MALM_POSTGRES_IMAGE: images.postgres,
    MALM_OBJECT_STORE_IMAGE: images.objectStore,
    MALM_PORT: context.port,
    MALM_ORIGIN: context.origin,
    MALM_HOME: malmHome(),
    MALM_DOCKER_SOCKET: context.socket.path,
    // The image runs as its own user by default; the key file it mounts is 0600
    // and belongs to the person who installed the server.
    MALM_UID: process.getuid?.() ?? 0,
    MALM_GID: process.getgid?.() ?? 0,
    ...secrets,
    MALM_MIGRATOR_DATABASE_URL: migratorUrl(secrets.MALM_POSTGRES_MIGRATOR_PASSWORD),
    MALM_RUNTIME_SHA256: images.runtimeSha256,
  };
};

const startProject = async (context: ComposeContext): Promise<void> => {
  context.progress('compose');
  const started = await composeProcess(
    context.run,
    await composeArgv('up', '--detach', '--remove-orphans', '--quiet-pull'),
  );
  if (started.code !== 0) {
    const stderr = redactToolOutput(started.stderr);
    throw serverError(
      'COMPOSE_UP_FAILED',
      'The local server did not start.',
      'Run malm server logs api to read what Docker reported, fix it, then run malm server up again.',
      stderr ? { stderr } : {},
    );
  }
};

/** A service that did not stay up is worth naming; a short-lived one is not. */
const serviceWarnings = (services: ComposeService[]): string[] =>
  services
    .filter((service) => !oneShotServices.has(service.Service))
    .filter((service) => service.State !== 'running')
    .map((service) =>
      service.State === 'exited'
        ? `The ${service.Service} service stopped with exit code ${String(service.ExitCode ?? 1)}; run malm server logs ${service.Service} to read why.`
        : `The ${service.Service} service is ${service.State}; run malm server logs ${service.Service} to read why.`,
    );

const recordFor = (options: {
  context: ComposeContext;
  images: ComposeImages;
  admin: ServerAdminIdentity | undefined;
  status: 'in_progress' | 'ready';
}): ComposeServerState => {
  const { context, images, admin, status } = options;
  return {
    schema_version: 2,
    runtime: 'compose',
    status,
    port: context.port,
    origin: context.origin,
    profile: 'local',
    images: { api: images.api, controller: images.controller, compute: images.compute },
    ...(admin ? { admin } : {}),
  };
};

/** The generated values a running server was installed with; a lost file is a refusal, not a reset. */
const assertValuesPresent = (context: ComposeContext): void => {
  if (context.existing !== undefined && context.previousEnv === undefined) {
    throw serverError(
      'SERVER_SECRETS_MISSING',
      'This machine records a local server, but the values it was installed with are gone.',
      'Restore malm.env beside the compose file from a copy. PostgreSQL keeps the passwords it was created with, so new ones cannot work. If nothing stored matters, run malm server down to delete the server and its data, then malm server up.',
    );
  }
};

/**
 * Install or upgrade the local server: render the compose project, start it,
 * wait for its API, create the first admin, then record it as ready.
 */
export const composeUp = async (
  raw: z.input<typeof serverUpOptionsSchema>,
  dependencies: Parameters<typeof preflight>[1] = {},
): Promise<ComposeUpResult> => {
  const context = await preflight(raw, dependencies);
  assertValuesPresent(context);
  context.progress('images');
  const env = environmentFor(context, context.install.images);
  await writeComposeProject({
    templateDirectory: context.install.templateDirectory,
    env,
    firstInstall: context.existing === undefined,
  });
  await writeServerState(
    recordFor({
      context,
      images: context.install.images,
      // A rerun after a failure must keep the identity it already created.
      admin: context.existing?.admin,
      status: 'in_progress',
    }),
  );
  await startProject(context);
  await waitForApi({ probe: context.probe, origin: context.origin, sleep: context.sleep });
  const identity = serverAdminFor(context.existing);
  const first = await ensureFirstAdmin({
    run: context.run,
    port: context.port,
    identity,
    reusable: context.existing?.status === 'ready' && context.existing.admin !== undefined,
  });
  await writeServerState(
    recordFor({
      context,
      images: context.install.images,
      // An admin this run reused still belongs in the record, or the next run would build another.
      admin: first.admin ? identity : context.existing?.admin,
      status: 'ready',
    }),
  );
  const warnings = [
    dockerControlWarning,
    ...serviceWarnings(await listComposeServices(context.run)),
  ];
  return {
    origin: context.origin,
    port: context.port,
    runtime: 'compose',
    directory: composeDirectory(),
    profile: 'local',
    admin: first.admin,
    warnings,
    next: [
      ...first.next,
      'Run malm server status to check the server, or malm server down to stop it and delete its data.',
    ],
  };
};

/** The caller holds the local server mutation lock, including during reset. */
export const serverUp = (...args: Parameters<typeof composeUp>): ReturnType<typeof composeUp> =>
  withServerMutationLock(() => composeUp(...args));
