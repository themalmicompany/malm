import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { EvalConfig, PreparedEvalCandidate } from '@malm/eval-contracts';
import { commandNameSchema } from './prepare-native-executable.schema.ts';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import { inspectStdioCandidate } from '../../interfaces/mcp.ts';
import { ensureRuntimeImage } from '../../runtime/build-image.ts';
import { imageExists } from '../../runtime/runtime-images.ts';
import { mcpReadinessRecipe } from '../../runtime/build-source-image.ts';
import { inspectLinuxExecutable } from './inspect-linux-executable.ts';

import { executePreparationDocker as execute } from '../../docker/runner.ts';
import { currentPreparationDocker } from '../../docker/context.ts';
import { downloadHostedExecutable } from './download/download.ts';

const downloadExecutable = async (sourceUrl: string): Promise<Buffer> => {
  let url = new URL(sourceUrl);
  // Release hosts commonly redirect to asset storage. Never downgrade to HTTP
  // or accept URL credentials; the configured checksum still verifies the bytes.
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('Executable downloads require HTTPS URLs without embedded credentials.');
    }
    const response = await fetch(url, { redirect: 'manual' }).catch(() => {
      throw new Error(
        'Could not reach the executable release host. Check the public HTTPS URL, network connection and certificate trust, then retry setup.',
      );
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) {
        throw new Error('The executable download redirected without a destination.');
      }
      url = new URL(location, url);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `Executable download returned HTTP ${String(response.status)}. Check the public release URL and retry setup.`,
      );
    }
    return Buffer.from(await response.arrayBuffer());
  }
  throw new Error(
    'Executable download exceeded five redirects. Use a direct HTTPS release-asset URL.',
  );
};

/** Both source kinds install the same retained bytes; only acquisition differs. */
export const prepareNativeExecutable = async (input: {
  evaluationDirectory: string;
  config: EvalConfig;
  environment?: NodeJS.ProcessEnv;
  preparationDirectory: string;
  protectedAddresses?: readonly string[];
}): Promise<PreparedEvalCandidate> => {
  const { config, preparationDirectory: directory } = input;
  const source = config.source;
  if (source?.kind !== 'local' && source?.kind !== 'download') {
    throw new Error(
      'Native preparation requires a local-executable or downloaded-executable source.',
    );
  }
  const target = config.interface;
  const server = target.kind === 'mcp-stdio' ? target : undefined;
  if (target.kind === 'mcp-http') {
    throw new Error(
      'Native executable preparation requires CLI or stdio MCP. HTTP MCP runs remotely.',
    );
  }
  const parsedCommand = commandNameSchema.safeParse(
    target.kind === 'cli' ? target.command : server?.command,
  );
  if (!parsedCommand.success) {
    throw new Error(
      'Set the native CLI/MCP command to a single executable name, such as my-cli. Malm installs the supplied file under that name; do not use an absolute path or a shell command.',
    );
  }
  const command = parsedCommand.data;
  const hosted = currentPreparationDocker();
  const bytes =
    source.kind === 'local'
      ? await readFile(resolve(input.evaluationDirectory, source.path)).catch(() => {
          throw new Error(
            'The local executable cannot be read. Check source.path relative to eval.json and file permissions, then retry setup.',
          );
        })
      : hosted
        ? await downloadHostedExecutable(source.url, hosted.signal, input.protectedAddresses)
        : await downloadExecutable(source.url);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (source.kind === 'download' && sha256 !== source.sha256) {
    throw new Error(
      'Downloaded executable SHA-256 does not match source.sha256. Nothing was installed. Verify the release URL and checksum from the publisher; do not replace the checksum merely to bypass this check.',
    );
  }
  const platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
  const { interpreter } = inspectLinuxExecutable(bytes, platform);
  // Hash, retain and install this one byte sequence so a changed local file or
  // release URL cannot silently change the candidate midway through preparation.
  hosted?.signal.throwIfAborted();
  await writeFile(join(directory, 'candidate.bin'), bytes, { mode: 0o600 });
  const base = await ensureRuntimeImage(config, directory);
  const assertBase = async () => {
    const inspected = await execute(['image', 'inspect', '--format', '{{.Id}}', base.image]);
    if (inspected.stdout.trim() !== base.image_id) {
      throw new Error('Native candidate base image changed during preparation.');
    }
  };
  await assertBase();
  const recorderScript = server
    ? null
    : await readFile(evaluationRuntimeFile('evidence/cli-recorder/cli-recorder.mjs'));
  const recorder = recorderScript
    ? {
        protocol: 'cli_recorder_v1' as const,
        commands: [command],
        script_sha256: createHash('sha256').update(recorderScript).digest('hex'),
        base_image_id: base.image_id,
      }
    : undefined;
  if (recorderScript) {
    await mkdir(join(directory, 'native-bin'), { mode: 0o700 });
    await writeFile(join(directory, 'native-bin', `.malm-real-${command}`), bytes, {
      mode: 0o600,
      flag: 'wx',
    });
    await writeFile(join(directory, 'native-bin', command), recorderScript, {
      mode: 0o600,
      flag: 'wx',
    });
  }
  const dockerfile = evaluationRuntimeFile(
    `preparation/sources/native-executable/${server ? 'native-executable' : 'native-cli'}.Dockerfile`,
  );
  const recipe = `${await readFile(dockerfile, 'utf8')}${server ? `\nUSER root\n${mcpReadinessRecipe}` : ''}`;
  const digest = createHash('sha256')
    .update(JSON.stringify({ sha256, command, base: base.image_id, recipe, recorder }))
    .digest('hex');
  const image = `malm-native:${digest}`;
  await writeFile(join(directory, 'Dockerfile'), recipe, { mode: 0o600 });
  if (server) {
    await cp(
      evaluationRuntimeFile('preparation/interfaces/mcp-readiness'),
      join(directory, 'mcp-readiness-check'),
      { recursive: true },
    );
  }
  if (!(await imageExists(image))) {
    await execute([
      'build',
      '--platform',
      platform,
      '--tag',
      image,
      '--build-arg',
      `BASE_IMAGE=${base.image}`,
      '--build-arg',
      `COMMAND=${command}`,
      directory,
    ]).catch(() => {
      throw new Error(
        'Could not build the native candidate image. Use an interface command that does not replace an existing runtime command such as node or opencode. Also check Docker availability and disk space, then retry setup.',
      );
    });
  }
  await assertBase();
  if (interpreter) {
    // Ask the known glibc loader to resolve libraries without running the CLI's
    // main function. No network, host mounts or credentials are provided.
    await execute([
      'run',
      '--rm',
      '--network',
      'none',
      '--platform',
      platform,
      image,
      interpreter,
      '--list',
      `/opt/malm/candidate-bin/${server ? command : `.malm-real-${command}`}`,
    ]).catch(() => {
      throw new Error(
        'The executable cannot load its required libraries in the Debian Bookworm runtime. Supply a compatible glibc binary or a statically linked build, then retry setup. Malm does not install arbitrary system libraries for native candidates.',
      );
    });
  }
  const inspected = await execute(['image', 'inspect', '--format', '{{.Id}}', image]);
  const runtime = {
    ...base,
    image,
    image_id: inspected.stdout.trim(),
    ...(recorder ? { cli_recorder: recorder } : {}),
  };
  // A Dockerfile RUN would copy the parent filesystem with the native snapshotter.
  try {
    await execute([
      'run',
      '--rm',
      '--network',
      'none',
      '--user',
      'malm',
      '--entrypoint',
      'sh',
      runtime.image_id,
      '-c',
      'for executable in "$@"; do test -x "$executable" || exit 1; done',
      'check-native-executables',
      ...(server ? [] : [`/opt/malm/candidate-bin/.malm-real-${command}`]),
      `/opt/malm/candidate-bin/${command}`,
    ]);
  } catch (error) {
    throw new Error(
      'Native candidate files must be executable as user malm. Check the supplied executable and recorder permissions, then repeat setup.',
      { cause: error },
    );
  }
  const identity = { name: command, sha256 };
  if (!server) {
    return {
      kind: 'cli',
      identity,
      runtime,
      command,
      args: [],
      inspection: { kind: 'cli', command },
    };
  }
  const args = server.args ?? [];
  return {
    kind: 'mcp-stdio',
    identity,
    runtime,
    command,
    args,
    name: server.server_name,
    inspection: await inspectStdioCandidate(config, runtime, input.environment),
  };
};
