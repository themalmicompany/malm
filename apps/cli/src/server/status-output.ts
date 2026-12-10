import { shellArgument, type HumanResult } from '../presentation.ts';
import type { ServerStatus } from './server.schema.ts';
import type { ServerStatusResult } from './status.ts';

const clusterField = (cluster: { exists: boolean; owned: boolean; running: boolean }): string => {
  if (!cluster.exists) {
    return 'not created';
  }
  if (!cluster.owned) {
    return 'exists but not owned by this CLI';
  }
  return cluster.running ? 'running (owned)' : 'stopped (owned)';
};

const readinessFields = (
  readiness: NonNullable<ServerStatus['readiness']>,
): Array<readonly [string, string]> => {
  const next = (argv: string[] | null) =>
    argv ? `, next: ${argv.map(shellArgument).join(' ')}` : '';
  const { admin_created: admin, trials_enabled: trials, node_image: node } = readiness;
  return [
    ['Admin', `${admin.ready ? 'created' : 'not created'}${next(admin.next)}`],
    [
      'Trials',
      `${trials.ready ? 'enabled' : `off (${trials.reason ?? 'unknown'}: no AI provider yet)`}${next(trials.next)}`,
    ],
    ['Nodes', `image ${node.image}, AppArmor ${node.apparmor}${next(node.next)}`],
    [
      'Claude plan',
      `${readiness.claude_plan.connected ? 'added' : 'not added'}${next(readiness.claude_plan.next)}`,
    ],
  ];
};

const addProvider = ', next: malm ai-providers add <provider>';

const aiProviderFields = (
  list: NonNullable<ServerStatusResult['ai_providers']>,
): Array<readonly [string, string]> => {
  const configured = list.providers.filter((item) => item.state === 'configured');
  return [
    [
      'AI providers',
      configured.length
        ? configured.map((item) => `${item.provider}: ${item.models.join(', ')}`).join('; ')
        : `none${addProvider}`,
    ],
    [
      'Reviews',
      list.review_models.length
        ? `on ${list.review_models.join(', ')}`
        : `off, they need an API key${addProvider}`,
    ],
  ];
};

const releaseField = (release: ServerStatus['release']): string =>
  release ? `${release.status} (revision ${String(release.revision)})` : 'not installed';

const podsField = (pods: ServerStatus['pods']): string =>
  pods.length
    ? pods
        .map((pod) => `${pod.name}  ${pod.ready}  ${pod.phase}  ${String(pod.restarts)} restarts`)
        .join('\n')
    : 'none';

const apiField = (api: ServerStatus['api']): string =>
  api.origin
    ? `${api.origin} ${api.reachable ? 'reachable' : 'unreachable'}`
    : 'no recorded origin';

const statusFields = (result: ServerStatusResult): Array<readonly [string, string]> => [
  [
    'State',
    result.state.exists ? `${result.state.phase} (port ${String(result.state.port)})` : 'no record',
  ],
  ['Runtime', result.runtime ?? 'none'],
  ['Cluster', clusterField(result.cluster)],
  ['Release', releaseField(result.release)],
  ['Pods', podsField(result.pods)],
  ['API', apiField(result.api)],
  ...(result.readiness ? readinessFields(result.readiness) : []),
  ...(result.ai_providers ? aiProviderFields(result.ai_providers) : []),
];

const notRunningNext = (result: ServerStatus): string =>
  result.cluster.exists && result.cluster.owned && !result.cluster.running
    ? 'Run malm server down, then malm server up, to recreate the stopped local cluster.'
    : result.state.exists && result.state.phase === 'in_progress'
      ? 'Run malm server reset --yes to finish an interrupted reset (it recreates the admin), or malm server up to finish an interrupted install.'
      : 'Run malm server up to create a local Malm server.';

const runningNext = (result: ServerStatus): Pick<HumanResult, 'next' | 'tone'> =>
  result.warnings
    ? { tone: 'warning', next: result.warnings.join('\n') }
    : { next: 'Run malm eval setup --init in an evaluation project.' };

const statusNext = (result: ServerStatus, running: boolean): Pick<HumanResult, 'next' | 'tone'> => {
  if (result.api.error) {
    return {
      tone: 'warning',
      next: [
        'The API did not answer. Check that the malm-api pod is ready, then run malm server status again. If the cluster is unhealthy, run malm server up to resume it.',
        ...(result.warnings ?? []),
      ].join('\n'),
    };
  }
  return running
    ? runningNext(result)
    : { tone: 'info', next: [notRunningNext(result), ...(result.warnings ?? [])].join('\n') };
};

/** The human view of `malm server status`. */
export const serverStatusView = (result: ServerStatusResult): HumanResult => {
  const running = result.cluster.running && result.release !== null;
  return {
    title: running ? 'Local Malm server is running' : 'No local Malm server is running',
    ...statusNext(result, running),
    fields: statusFields(result),
  };
};
