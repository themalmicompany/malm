import type { Command } from 'commander';
import { printProgress, printResult, type OutputMode } from '../presentation.ts';
import { composeLogService, serverLogs } from './compose/logs.ts';
import { composeReset } from './compose/reset.ts';
import { serverStatus } from './compose/status.ts';
import { composeStatusView } from './compose/status-output.ts';
import { serverUp } from './compose/up.ts';
import { serverDown } from './compose/down.ts';
import { serverStatusView } from './status-output.ts';
import { downloadRecordedRuntimeImages } from './runtime-images.ts';
import { runProcess } from './process.ts';

/** Server phases take minutes; a --json run still gets one plain line per phase on stderr. */
export const serverProgress = (mode: OutputMode, message: string): void => {
  if (mode === 'json') {
    process.stderr.write(`${message}\n`);
  } else {
    printProgress(mode, message);
  }
};

/** The password is shown once, on stderr in every mode, so stdout and --json never carry it. */
export const printAdminPassword = <T extends { admin: { email: string; password: string } | null }>(
  result: T,
): Omit<T, 'admin'> & { admin: { email: string } | null } => {
  if (result.admin) {
    process.stderr.write(
      `Admin email: ${result.admin.email}\nAdmin password: ${result.admin.password}\nSave the password now. It is not shown again.\n`,
    );
  }
  return { ...result, admin: result.admin && { email: result.admin.email } };
};

const imagesKeptNote =
  'The Docker images malm server up pulled stay on disk and can take several GB. Run malm server down --remove-images to delete them.';

const registerUp = (server: Command, mode: () => OutputMode, packageRoot: string): void => {
  const up = server
    .command('up')
    .description('Start Malm’s services on Docker Compose and expose the API on 127.0.0.1')
    .option('--source <directory>', 'Malm source checkout to build images from')
    .option('--port <port>', 'Loopback port for the API', '3100')
    .action(async (raw: { source?: string; port?: string }) => {
      const selectedMode = mode();
      const result = await serverUp(
        {
          ...raw,
          // The default is not a request: an existing server keeps the port it recorded.
          portExplicit: up.getOptionValueSource('port') === 'cli',
        },
        {
          packageRoot,
          progress: (message) => {
            serverProgress(selectedMode, message);
          },
          log: (message) => {
            serverProgress(selectedMode, message);
          },
        },
      );
      printResult(printAdminPassword(result), selectedMode, {
        title: 'Local Malm server is running',
        fields: [
          ['API', result.origin],
          ['Runtime', 'Docker Compose'],
          ['Compose', result.directory],
          ['Profile', result.profile],
        ],
        next: [...result.next, ...result.warnings].join('\n'),
        ...(result.warnings.length ? { tone: 'warning' as const } : {}),
      });
    });
};

const downNext = (result: {
  removed: boolean;
  warnings: string[];
  fallback: string;
  imagesKept: boolean;
}): string => {
  const lines = result.warnings.length > 0 ? [result.warnings.join('\n')] : [];
  if (result.removed) {
    lines.push('Run malm server up to create a local Malm server again.');
  }
  if (result.imagesKept) {
    lines.push(result.fallback);
  }
  return lines.length > 0 ? lines.join('\n') : result.fallback;
};

const imagesField = (images: { removed: number; bytes: number }): readonly [string, string] => [
  'Images',
  `${String(images.removed)} removed, ${(images.bytes / 1e9).toFixed(1)} GB freed`,
];

const composeDownFields = (
  result: Extract<Awaited<ReturnType<typeof serverDown>>, { runtime: 'compose' }>,
): Array<readonly [string, string]> => [
  ['Runtime', 'Docker Compose'],
  ['Compose', result.directory],
  ['Profile', result.profile_removed ? 'removed' : 'not present'],
  ...(result.images ? [imagesField(result.images)] : []),
];

const composeDownView = (result: Awaited<ReturnType<typeof serverDown>>, mode: OutputMode) => {
  if (result.runtime === 'k3d') {
    printResult(result, mode, {
      title: result.removed ? 'Local Malm server stopped' : 'No local Malm server to stop',
      next: downNext({
        ...result,
        fallback: imagesKeptNote,
        imagesKept: result.images === undefined,
      }),
      fields: [
        ['Runtime', 'Kubernetes (k3d)'],
        ['Profile', result.profile_removed ? 'removed' : 'not present'],
      ],
      ...(result.warnings.length ? { tone: 'warning' as const } : {}),
    });
    return;
  }
  printResult(result, mode, {
    title: result.removed ? 'Local Malm server stopped' : 'No local Malm server to stop',
    next: downNext({
      ...result,
      fallback: imagesKeptNote,
      imagesKept: result.images === undefined,
    }),
    fields: composeDownFields(result),
    ...(result.warnings.length ? { tone: 'warning' as const } : {}),
  });
};

const registerDown = (server: Command, mode: () => OutputMode): void => {
  server
    .command('down')
    .description('Stop the local server and delete its data, volumes and credentials')
    .option('--remove-images', 'Also delete the Malm images the server pulled or built')
    .action(async (options: { removeImages?: true }) => {
      composeDownView(await serverDown({ removeImages: options.removeImages === true }), mode());
    });
};

const registerStatus = (server: Command, mode: () => OutputMode): void => {
  server
    .command('status')
    .description('Report the local server, its services and whether the API answers')
    .action(async () => {
      const result = await serverStatus();
      const view =
        result.runtime === 'compose' ? composeStatusView(result) : serverStatusView(result);
      printResult(result, mode(), view);
      if (result.api.error) {
        process.exitCode = 1;
      }
    });
};

const registerLogs = (server: Command): void => {
  server
    .command('logs')
    .description('Stream one service’s logs')
    .argument('<target>', 'api, controller, postgresql, object-store or report-publisher')
    .option('--tail <lines>', 'Lines of history before streaming', '200')
    .option('--follow', 'Keep streaming new lines')
    .action(async (target: string, raw: { tail?: string; follow?: boolean }) => {
      await serverLogs(composeLogService(target), {
        tail: raw.tail ?? '200',
        follow: raw.follow === true,
      });
    });
};

/** The detached download `server up` starts; hidden because the next eval retries it anyway. */
const registerRuntimeImages = (server: Command): void => {
  server
    .command('runtime-images', { hidden: true })
    .description('Download the release runtime images the local server records')
    .action(async () => {
      await downloadRecordedRuntimeImages(runProcess, (message) => {
        process.stdout.write(`${new Date().toISOString()} ${message}\n`);
      });
    });
};

const registerReset = (server: Command, mode: () => OutputMode, packageRoot: string): void => {
  server
    .command('reset')
    .description('Wipe local Malm data and install the server again')
    .option('--source <directory>', 'Malm source checkout to build images from')
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (raw: { source?: string; yes?: boolean }) => {
      const selectedMode = mode();
      const result = await composeReset(raw, {
        packageRoot,
        stdinIsTty: selectedMode === 'human' && process.stdin.isTTY,
        progress: (message) => {
          serverProgress(selectedMode, message);
        },
        log: (message) => {
          serverProgress(selectedMode, message);
        },
      });
      printResult(printAdminPassword(result), selectedMode, {
        title: 'Local Malm server was reset',
        fields: [
          ['API', result.origin],
          ['Runtime', 'Docker Compose'],
          ['Compose', result.directory],
          ['Profile', result.profile],
        ],
        next: [...result.next, ...result.warnings].join('\n'),
        ...(result.warnings.length ? { tone: 'warning' as const } : {}),
      });
    });
};

export const registerServerCommands = (
  program: Command,
  mode: () => OutputMode,
  packageRoot: string,
): void => {
  const server = program.command('server').description('Run a local Malm server in Docker');
  registerUp(server, mode, packageRoot);
  registerDown(server, mode);
  registerStatus(server, mode);
  registerLogs(server);
  registerReset(server, mode, packageRoot);
  registerRuntimeImages(server);
};
