import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import { CliError } from '../../errors.ts';
import { serverError } from '../failures.ts';
import { minimumDockerMemoryBytes } from '../lifecycle/names.ts';
import { dockerMemoryBytes } from '../lifecycle/docker.ts';
import { isLoopbackPortInUse } from '../ports.ts';
import { runProcess } from '../process.ts';
import type { runProcess as runProcessType } from '../process.ts';
import { serverUpOptionsSchema, type ComposeServerState } from '../server.schema.ts';
import { readServerState } from '../state.ts';
import type { ComposeEnv } from './compose.schema.ts';
import type { ComposeInstall } from './images.ts';
import { resolveComposeInstall } from './images.ts';
import { listComposeServices, probeApi } from './services.ts';
import { composeOrigin } from './project.ts';
import { readComposeEnv } from './settings.ts';
import type { DockerSocket } from './socket.ts';
import { detectDockerSocket } from './socket.ts';

type Run = typeof runProcessType;

export type ComposeContext = {
  run: Run;
  sleep: (milliseconds: number) => Promise<unknown>;
  probe: (origin: string) => Promise<number>;
  progress: (message: string) => void;
  log: (message: string) => void;
  options: z.infer<typeof serverUpOptionsSchema>;
  existing: ComposeServerState | undefined;
  previousEnv: ComposeEnv | undefined;
  socket: DockerSocket;
  port: number;
  origin: string;
  install: ComposeInstall;
};

const parseOptions = (raw: z.input<typeof serverUpOptionsSchema>) => {
  const options = serverUpOptionsSchema.parse(raw);
  if (options.runtime !== undefined && options.runtime !== 'compose') {
    throw new CliError({
      code: 'RUNTIME_UNSUPPORTED',
      message: `malm server up does not support the "${options.runtime}" runtime.`,
      hint: 'Run malm server up without --runtime; it runs Malm’s services on Docker Compose.',
      exitCode: 2,
    });
  }
  return options;
};

const runtimeReplaced = () =>
  serverError(
    'SERVER_RUNTIME_REPLACED',
    'This machine records a Kubernetes local server (k3d), and this version runs Malm’s services on Docker Compose.',
    'Run malm server down to remove the old server and its data, then run malm server up. Copy anything you need from the old server first.',
  );

/** The compose record, or a refusal when this machine records the older runtime. */
const existingComposeRecord = async (): Promise<ComposeServerState | undefined> => {
  const record = await readServerState();
  if (record === undefined) {
    return undefined;
  }
  if (record.runtime !== 'compose') {
    throw runtimeReplaced();
  }
  return record;
};

const assertDockerMemory = async (run: Run) => {
  const memory = await dockerMemoryBytes(run);
  if (memory < minimumDockerMemoryBytes) {
    throw serverError(
      'LOW_MEMORY',
      `Docker reports ${(memory / 1024 ** 3).toFixed(1)} GiB of memory; the local server needs at least 6 GiB.`,
      'In Docker Desktop, open Settings, Resources, and set Memory to 6 GiB or more (8 GiB recommended), then retry.',
      { available_bytes: memory, minimum_bytes: minimumDockerMemoryBytes },
    );
  }
};

const portMismatch = (existing: ComposeServerState, port: number) =>
  serverError(
    'PORT_MISMATCH',
    `The local server already publishes 127.0.0.1:${String(existing.port)}.`,
    'Run malm server down, then malm server up with the new port.',
    { current_port: existing.port, requested_port: port },
  );

const portTaken = (port: number) =>
  serverError(
    'PORT_IN_USE',
    `Port ${String(port)} on loopback is already in use.`,
    'Stop whatever listens on that port, or run malm server up --port <port> with a free one.',
    { port },
  );

/** A recorded port wins unless the user names a new one, and a live server keeps its own port. */
const projectRunning = async (
  run: Run,
  existing: ComposeServerState | undefined,
): Promise<boolean> =>
  existing !== undefined &&
  (await listComposeServices(run)).some((service) => service.State === 'running');

/** A recorded port wins unless the user names a new one. */
const requestedPort = (
  existing: ComposeServerState | undefined,
  requested: z.infer<typeof serverUpOptionsSchema>,
): number => (existing && !requested.portExplicit ? existing.port : requested.port);

/**
 * A live server keeps the port it published; a stopped one only needs its port
 * free before the project starts.
 */
const assertPortUsable = async (options: {
  port: number;
  existing: ComposeServerState | undefined;
  running: boolean;
  portInUse: (port: number) => Promise<boolean>;
}) => {
  const { port, existing, running, portInUse: isInUse } = options;
  if (running) {
    if (existing !== undefined && port !== existing.port) {
      throw portMismatch(existing, port);
    }
    return;
  }
  if (await isInUse(port)) {
    throw portTaken(port);
  }
};

const resolvePort = async (options: {
  run: Run;
  existing: ComposeServerState | undefined;
  requested: z.infer<typeof serverUpOptionsSchema>;
  portInUse: (port: number) => Promise<boolean>;
}): Promise<number> => {
  const { run, existing, requested, portInUse } = options;
  const port = requestedPort(existing, requested);
  await assertPortUsable({
    port,
    existing,
    running: await projectRunning(run, existing),
    portInUse,
  });
  return port;
};

/** The host the active Docker context reaches, when the CLI can read it. */
const activeContextHost = async (run: Run): Promise<string | undefined> => {
  try {
    const inspected = await run([
      'docker',
      'context',
      'inspect',
      '--format',
      '{{.Endpoints.docker.Host}}',
    ]);
    const host = inspected.stdout.trim();
    return inspected.code === 0 && host !== '' ? host : undefined;
  } catch {
    return undefined;
  }
};

/** Every caller-provided seam with its production default in one place. */
const resolved = (dependencies: Parameters<typeof preflight>[1]) => ({
  run: dependencies.run ?? runProcess,
  log: dependencies.log ?? (() => undefined),
  progress: dependencies.progress ?? (() => undefined),
  sleep: dependencies.sleep ?? delay,
  probe: dependencies.probe ?? probeApi,
  portInUse: dependencies.portInUse ?? isLoopbackPortInUse,
});

/**
 * Validate the request and this machine before anything is pulled, written or
 * started: Docker answers, the runtime is Compose, the record matches, the port
 * is free and the compose values are readable.
 */
export const preflight = async (
  raw: z.input<typeof serverUpOptionsSchema>,
  dependencies: {
    run?: Run;
    sleep?: (milliseconds: number) => Promise<unknown>;
    probe?: (origin: string) => Promise<number>;
    portInUse?: (port: number) => Promise<boolean>;
    socket?: DockerSocket;
    packageRoot?: string | undefined;
    cwd?: string | undefined;
    progress?: (message: string) => void;
    log?: (message: string) => void;
  },
): Promise<ComposeContext> => {
  const seams = resolved(dependencies);
  const options = parseOptions(raw);
  const existing = await existingComposeRecord();
  await assertDockerMemory(seams.run);
  const socket =
    dependencies.socket ??
    (await detectDockerSocket({ contextHost: await activeContextHost(seams.run) }));
  const previousEnv = await readComposeEnv();
  const port = await resolvePort({
    run: seams.run,
    existing,
    requested: options,
    portInUse: seams.portInUse,
  });
  const install = await resolveComposeInstall({
    run: seams.run,
    packageRoot: dependencies.packageRoot,
    source: options.source,
    cwd: dependencies.cwd,
    log: seams.log,
  });
  return {
    ...seams,
    options,
    existing,
    previousEnv,
    socket,
    port,
    origin: composeOrigin(port),
    install,
  };
};
