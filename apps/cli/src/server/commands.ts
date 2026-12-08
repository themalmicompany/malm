import type { Command } from 'commander';
import { CliError } from '../errors.ts';
import { printProgress, printResult, type OutputMode } from '../presentation.ts';
import { serverDown, serverUp, type ServerPhase } from './lifecycle.ts';
import { serverLogs, serverReset, serverStatus } from './operations.ts';
import { serverStatusView } from './status-output.ts';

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

const registerUp = (server: Command, mode: () => OutputMode, packageRoot: string): void => {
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
};

const registerDown = (server: Command, mode: () => OutputMode): void => {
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
};

const registerStatus = (server: Command, mode: () => OutputMode): void => {
  server
    .command('status')
    .description('Report the local server, release, pods, API reachability and trial readiness')
    .action(async () => {
      const result = await serverStatus();
      printResult(result, mode(), serverStatusView(result));
      if (result.api.error) {
        process.exitCode = 1;
      }
    });
};

const registerLogs = (server: Command): void => {
  server
    .command('logs')
    .description('Stream API, controller or trial pod logs')
    .argument('<target>', 'api, controller or trial')
    .argument('[id]', 'Trial runtime id (required for trial)')
    .option('--tail <lines>', 'Lines of history before streaming', '200')
    .option('--follow', 'Keep streaming new lines')
    .action(
      async (target: string, id: string | undefined, raw: { tail?: string; follow?: boolean }) => {
        await serverLogs(logTarget(target), {
          id,
          tail: raw.tail ?? 200,
          follow: raw.follow === true,
        });
      },
    );
};

const registerReset = (server: Command, mode: () => OutputMode, packageRoot: string): void => {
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

export const registerServerCommands = (
  program: Command,
  mode: () => OutputMode,
  packageRoot: string,
): void => {
  const server = program.command('server').description('Run a local Malm server on Docker/k3d');
  registerUp(server, mode, packageRoot);
  registerDown(server, mode);
  registerStatus(server, mode);
  registerLogs(server);
  registerReset(server, mode, packageRoot);
};
