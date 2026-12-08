import type { Command } from 'commander';
import { CliError } from '../errors.ts';
import { printProgress, printResult, shellArgument, type OutputMode } from '../presentation.ts';
import { serverDown, serverUp, type ServerPhase } from './lifecycle.ts';
import { serverLogs, serverReset, serverStatus } from './operations.ts';
import type { ServerStatus } from './server.schema.ts';

/** Server phases take minutes; a --json run still gets one plain line per phase on stderr. */
const serverProgress = (mode: OutputMode, message: string): void => {
  if (mode === 'json') {
    process.stderr.write(`${message}\n`);
  } else {
    printProgress(mode, message);
  }
};

const phaseLines: Record<ServerPhase, string> = {
  preflight: 'Preflight: Docker, checkout and ports',
  build: 'Build: local images',
  cluster: 'Cluster: prepare the runtime',
  import: 'Import: load the API image',
  install: 'Install: Malm chart',
  admin: 'Admin: first built-in admin',
  profile: 'Profile: save the local profile',
};

const imagesKeptNote =
  'The Docker images from malm server up stay on disk and can take several GB. Run malm server down --remove-images to delete them.';

type LogTarget = 'api' | 'controller' | 'trial';

const logTarget = (value: string): LogTarget => {
  if (value === 'api' || value === 'controller' || value === 'trial') {
    return value;
  }
  throw new CliError({
    code: 'INVALID_ARGUMENTS',
    message: `Unknown logs target "${value}".`,
    hint: 'Use malm server logs api, malm server logs controller, or malm server logs trial <id>.',
    exitCode: 2,
  });
};

const clusterField = (cluster: { exists: boolean; owned: boolean; running: boolean }): string => {
  if (!cluster.exists) {
    return 'not created';
  }
  if (!cluster.owned) {
    return 'exists but not owned by this CLI';
  }
  return cluster.running ? 'running (owned)' : 'stopped (owned)';
};

export const registerServerCommands = (
  program: Command,
  mode: () => OutputMode,
  packageRoot: string,
): void => {
  const server = program.command('server').description('Run a local Malm server on Docker/k3d');
  const up = server
    .command('up')
    .description('Build, install and expose a local Malm server on 127.0.0.1')
    .option(
      '--source <directory>',
      'Malm source checkout to build (default: nearest parent containing charts/malm)',
    )
    .option('--port <port>', 'Loopback port for the API', '3100')
    .option('--runtime <runtime>', 'Local runtime (k3d)')
    .option(
      '--claude-plan',
      'Install the trial controller for Claude plan runs without a provider key',
    )
    .option('--admin-email <email>', 'Create the first admin with this email')
    .option('--admin-name <name>', 'First admin display name')
    .option('--admin-org <organization>', 'First admin organization name')
    .option('--admin-slug <slug>', 'First admin organization slug')
    .action(
      async (raw: {
        source?: string;
        port?: string;
        runtime?: string;
        claudePlan?: boolean;
        adminEmail?: string;
        adminName?: string;
        adminOrg?: string;
        adminSlug?: string;
      }) => {
        const selectedMode = mode();
        const result = await serverUp(
          {
            ...raw,
            portExplicit: up.getOptionValueSource('port') === 'cli',
          },
          {
            packageRoot,
            stdinIsTty: selectedMode === 'human' && process.stdin.isTTY,
            progress: (phase) => {
              serverProgress(selectedMode, phaseLines[phase]);
            },
            log: (message) => {
              serverProgress(selectedMode, message);
            },
          },
        );
        const fields: Array<readonly [string, string]> = [
          ['API', result.origin],
          ['Runtime', result.runtime],
          ['Cluster', `${result.cluster} (${result.context})`],
          ['Profile', result.profile],
        ];
        if (result.admin) {
          fields.push(['Set password', result.admin.set_password_url]);
        }
        printResult(result, selectedMode, {
          title: 'Local Malm server is running',
          fields,
          next: [...result.next, ...result.warnings].join('\n'),
          ...(result.warnings.length ? { tone: 'warning' as const } : {}),
        });
      },
    );
  server
    .command('down')
    .description('Delete the local Malm server resources this CLI created')
    .option('--remove-images', 'Also delete the Docker images the server build created')
    .action(async (options: { removeImages?: true }) => {
      const result = await serverDown({ removeImages: options.removeImages === true });
      printResult(result, mode(), {
        title: result.removed ? 'Local Malm server stopped' : 'No local Malm server to stop',
        fields: [
          ['Cluster', result.cluster],
          ['Profile', result.profile_removed ? 'removed' : 'not present'],
          ...(result.images
            ? [
                [
                  'Images',
                  `${String(result.images.removed)} removed, ${(result.images.bytes / 1e9).toFixed(1)} GB freed`,
                ] as const,
              ]
            : []),
        ],
        ...(result.warnings.length
          ? { tone: 'warning' as const, next: result.warnings.join('\n') }
          : result.images
            ? {}
            : { next: imagesKeptNote }),
      });
    });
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
        `${trials.ready ? 'enabled' : `off (${trials.reason ?? 'unknown'}: set a provider key or pass --claude-plan)`}${next(trials.next)}`,
      ],
      ['Nodes', `image ${node.image}, AppArmor ${node.apparmor}${next(node.next)}`],
      [
        'Claude plan',
        `${readiness.claude_plan.connected ? 'connected' : 'not connected'}${next(readiness.claude_plan.next)}`,
      ],
    ];
  };
  server
    .command('status')
    .description('Report the local server, release, pods, API reachability and trial readiness')
    .action(async () => {
      const result = await serverStatus();
      const running = result.cluster.running && result.release !== null;
      const fields: Array<readonly [string, string]> = [
        [
          'State',
          result.state.exists
            ? `${result.state.phase} (port ${String(result.state.port)})`
            : 'no record',
        ],
        ['Runtime', result.runtime ?? 'none'],
        ['Cluster', clusterField(result.cluster)],
        [
          'Release',
          result.release
            ? `${result.release.status} (revision ${String(result.release.revision)})`
            : 'not installed',
        ],
        [
          'Pods',
          result.pods.length
            ? result.pods
                .map(
                  (pod) =>
                    `${pod.name}  ${pod.ready}  ${pod.phase}  ${String(pod.restarts)} restarts`,
                )
                .join('\n')
            : 'none',
        ],
        [
          'API',
          result.api.origin
            ? `${result.api.origin} ${result.api.reachable ? 'reachable' : 'unreachable'}`
            : 'no recorded origin',
        ],
        ...(result.readiness ? readinessFields(result.readiness) : []),
      ];
      printResult(result, mode(), {
        title: running ? 'Local Malm server is running' : 'No local Malm server is running',
        ...(result.api.error
          ? {
              tone: 'warning' as const,
              next: 'The API did not answer. Check that the malm-api pod is ready, then run malm server status again. If the cluster is unhealthy, run malm server up to resume it.',
            }
          : running
            ? result.warnings
              ? { tone: 'warning' as const, next: result.warnings.join('\n') }
              : {}
            : {
                tone: 'info' as const,
                next:
                  result.cluster.exists && result.cluster.owned && !result.cluster.running
                    ? 'Run malm server down, then malm server up, to recreate the stopped local cluster.'
                    : result.state.exists && result.state.phase === 'in_progress'
                      ? 'Run malm server reset --yes to finish an interrupted reset (it recreates the admin), or malm server up to finish an interrupted install.'
                      : 'Run malm server up to create a local Malm server.',
              }),
        fields,
      });
      if (result.api.error) {
        process.exitCode = 1;
      }
    });
  server
    .command('logs')
    .description('Stream API, controller or trial pod logs')
    .argument('<target>', 'api, controller or trial')
    .argument('[id]', 'Trial runtime id (required for trial)')
    .option('--tail <lines>', 'Lines of history before streaming', '200')
    .option('--follow', 'Keep streaming new lines')
    .action(
      async (target: string, id: string | undefined, raw: { tail?: string; follow?: boolean }) => {
        await serverLogs(logTarget(target), id, {
          tail: raw.tail ?? 200,
          follow: raw.follow === true,
        });
      },
    );
  server
    .command('reset')
    .description('Wipe local Malm data and reinstall the server from the current images')
    .option(
      '--source <directory>',
      'Malm source checkout with the chart (default: nearest parent containing charts/malm)',
    )
    .option('--yes', 'Skip the confirmation prompt')
    .option(
      '--claude-plan',
      'Reinstall the trial controller for Claude plan runs without a provider key',
    )
    .option('--admin-email <email>', 'Recreate the first admin with this email')
    .option('--admin-name <name>', 'Recreated admin display name')
    .option('--admin-org <organization>', 'Recreated admin organization name')
    .option('--admin-slug <slug>', 'Recreated admin organization slug')
    .action(
      async (raw: {
        source?: string;
        yes?: boolean;
        claudePlan?: boolean;
        adminEmail?: string;
        adminName?: string;
        adminOrg?: string;
        adminSlug?: string;
      }) => {
        const selectedMode = mode();
        const result = await serverReset(raw, {
          packageRoot,
          stdinIsTty: selectedMode === 'human' && process.stdin.isTTY,
          progress: (phase) => {
            serverProgress(selectedMode, phaseLines[phase]);
          },
          log: (message) => {
            serverProgress(selectedMode, message);
          },
        });
        const fields: Array<readonly [string, string]> = [
          ['API', result.origin],
          ['Runtime', result.runtime],
          ['Cluster', `${result.cluster} (${result.runtime})`],
          ['Profile', result.profile],
        ];
        if (result.admin) {
          fields.push(['Set password', result.admin.set_password_url]);
        }
        printResult(result, selectedMode, {
          title: 'Local Malm server was reset',
          fields,
          next: [...result.next, ...result.warnings].join('\n'),
          ...(result.warnings.length ? { tone: 'warning' as const } : {}),
        });
      },
    );
};
