import { redactToolOutput, serverError } from '../failures.ts';
import type { runProcess } from '../process.ts';
import { detectTrialApparmor } from '../apparmor.ts';
import type { CliError } from '../../errors.ts';
import { containerExists, containerLabel, inspectContainer } from './docker.ts';
import { nodeHosts, ownershipValue, preparationAgentHost, serverHost } from './names.ts';

export const verifyLocalTrialApparmor = (run: typeof runProcess, source: string) =>
  detectTrialApparmor(run, nodeHosts, source);

/** Docker's view of a node container: state, restarting, restart count and k3d's pinned IP label. */
export const nodeHealthFormat =
  '{{.State.Status}} {{.State.Restarting}} {{.RestartCount}} {{index .Config.Labels "k3d.node.staticIP"}}';
const nodeHealthPollMs = 5000;
// About 90 s: k3s on an agent that got a new IP fails a few times, then re-registers by itself.
const nodeHealthPolls = 18;

const readNodeHealth = async (run: typeof runProcess, node: string) => {
  const health = await inspectContainer(run, node, nodeHealthFormat);
  if (health === undefined) {
    return undefined;
  }
  const [status = '', restarting = '', restarts = '', ...label] = health.split(' ');
  // Docker prints a missing label as `<no value>`.
  const staticIp = label.join(' ');
  return {
    status,
    restarting: restarting === 'true',
    restarts: Number(restarts) || 0,
    pinned: staticIp !== '' && staticIp !== '<no value>',
  };
};

type NodeHealth = NonNullable<Awaited<ReturnType<typeof readNodeHealth>>>;

const isUp = (health: NodeHealth) => health.status === 'running' && !health.restarting;

/** Poll one node until it settles or the bounded wait runs out; return its last reading. */
const waitForNode = async (
  read: () => Promise<NodeHealth | undefined>,
  sleep: (ms: number) => Promise<unknown>,
  initial: NodeHealth,
) => {
  let health = initial;
  let settled = false;
  for (let poll = 0; poll < nodeHealthPolls; poll += 1) {
    const up = isUp(health);
    // A node that has restarted before must keep its count across one poll to count as settled.
    if (up && (health.restarts === 0 || settled)) {
      break;
    }
    const previous = health.restarts;
    await sleep(nodeHealthPollMs);
    health = (await read()) ?? { ...health, status: 'removed' };
    settled = up && health.restarts === previous;
  }
  return health;
};

const lastFatalLine = async (run: typeof runProcess, node: string) => {
  const logs = await run(['docker', 'logs', '--tail', '200', node]);
  const fatalLine = `${logs.stdout}\n${logs.stderr}`
    .split('\n')
    .findLast((line) => line.includes('level=fatal'));
  return fatalLine ? redactToolOutput(fatalLine).slice(0, 500) : undefined;
};

// Only an unpinned server node cannot recover a changed IP; agents re-register by themselves.
const lostItsAddress = (node: string, health: NodeHealth, fatal: string | undefined) =>
  node === serverHost &&
  !health.pinned &&
  fatal?.includes('failed to find interface with specified node ip') === true;

const unhealthyNodeError = (
  node: string,
  health: NodeHealth,
  fatal: string | undefined,
): CliError =>
  serverError(
    'CLUSTER_NODE_UNHEALTHY',
    `The local cluster node ${node} is not healthy after ${String((nodeHealthPolls * nodeHealthPollMs) / 1000)} seconds (state ${health.status}, ${health.restarting ? 'restarting' : 'not restarting'}).` +
      (fatal ? ` Its last fatal log line: ${fatal}` : ''),
    lostItsAddress(node, health, fatal)
      ? 'The server node got a new Docker IP address after a restart, and this cluster was created by an older Malm without a fixed one, so it cannot start again. Back up anything you need, then run malm server down and malm server up. down deletes the local server data; clusters created by this version keep their address.'
      : `Wait a minute and run malm server up again; a node often recovers by itself after a restart. If it keeps failing, read docker logs ${node} for the cause.`,
    {
      node,
      state: health.status,
      restarting: health.restarting,
      restart_count: health.restarts,
      pinned: health.pinned,
    },
  );

/**
 * A crash-looping node otherwise first shows up as a misleading AppArmor or API
 * error later in `up`, so name it, with its last fatal log line, before any work.
 * The restart count is cumulative, so a node only fails while it is still down
 * or still restarting after a bounded wait.
 */
export const assertClusterNodesHealthy = async (
  run: typeof runProcess,
  sleep: (ms: number) => Promise<unknown>,
) => {
  for (const node of nodeHosts) {
    let initial = await readNodeHealth(run, node);
    if (initial === undefined) {
      continue;
    }
    // Docker or the Mac restarting leaves cleanly stopped nodes that nothing else starts.
    // A failed start is not fatal here: the health wait below reports the node as unhealthy.
    if (initial.status === 'exited' || initial.status === 'created') {
      await run(['docker', 'start', node]);
      initial = (await readNodeHealth(run, node)) ?? initial;
    }
    const health = await waitForNode(() => readNodeHealth(run, node), sleep, initial);
    if (!isUp(health)) {
      throw unhealthyNodeError(node, health, await lastFatalLine(run, node));
    }
  }
};

export const requirePreparationPool = async (run: typeof runProcess): Promise<void> => {
  if (
    !(await containerExists(run, preparationAgentHost)) ||
    (await containerLabel(run, preparationAgentHost)) !== ownershipValue
  ) {
    throw serverError(
      'SERVER_CLUSTER_OUTDATED',
      'The local cluster is missing its owned 128-PID preparation node.',
      'Run malm server down, then malm server up to recreate the cluster with both child-pod pools.',
    );
  }
};
