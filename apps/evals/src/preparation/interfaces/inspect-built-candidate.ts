import type { EvalConfig, PreparedEvalCandidate, PreparedEvalRuntime } from '@malm/eval-contracts';
import { inspectStdioCandidate } from './mcp.ts';
import { inspectLinuxExecutable } from '../sources/native-executable/inspect-linux-executable.ts';

import { executePreparationDocker as execute } from '../docker/runner.ts';

export const candidateCommand = (config: EvalConfig): string => {
  if (config.interface.kind === 'plugin') {
    throw new Error('Plugin preparation does not select a single executable.');
  }
  if (config.interface.kind === 'cli') {
    return config.interface.command;
  }
  if (config.interface.kind === 'mcp-http') {
    throw new Error(
      'Package/project preparation requires CLI or stdio MCP, not a remote HTTP endpoint.',
    );
  }
  const command = config.interface.command;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(command)) {
    throw new Error(
      'Use a single installed executable name for interface.command. Put launch arguments in interface.args.',
    );
  }
  return command;
};

/** Installation is checked without guessing a CLI startup flag. MCP has an explicit readiness protocol. */
export const inspectBuiltCandidate = async (input: {
  config: EvalConfig;
  environment?: NodeJS.ProcessEnv;
  runtime: PreparedEvalRuntime;
  identity: PreparedEvalCandidate['identity'];
}): Promise<PreparedEvalCandidate> => {
  const { config, runtime, identity } = input;
  if (config.interface.kind === 'plugin') {
    throw new Error('Use plugin preparation for plugin candidates.');
  }
  const command = candidateCommand(config);
  const source = config.source;
  const compiled =
    source?.kind === 'go' ||
    source?.kind === 'cargo' ||
    (source?.kind === 'git-repository' &&
      source.build &&
      ['go', 'rust', 'binary'].includes(source.build.kind));
  if (compiled) {
    const binary = `/opt/malm/candidate-bin/${command}`;
    const bytes = await execute(
      ['run', '--rm', '--network', 'none', '--entrypoint', 'cat', runtime.image_id, binary],
      { encoding: 'buffer', maxBuffer: 128 * 1024 * 1024 },
    );
    const { interpreter } = inspectLinuxExecutable(bytes.stdout, runtime.platform);
    if (interpreter) {
      await execute([
        'run',
        '--rm',
        '--network',
        'none',
        '--entrypoint',
        interpreter,
        runtime.image_id,
        '--list',
        binary,
      ]).catch(() => {
        throw new Error(
          `Executable ${command} cannot load in the shared runtime. Read the build log and use a static or Debian Bookworm-compatible build; custom system libraries are not installed automatically.`,
        );
      });
    }
  }
  await execute([
    'run',
    '--rm',
    '--network',
    'none',
    '--entrypoint',
    'sh',
    runtime.image_id,
    '-c',
    'command -v "$1" >/dev/null',
    'check-command',
    command,
  ]).catch(() => {
    throw new Error(
      `The prepared image does not expose executable ${command} to the malm user. Check the selected executable and build output, then rerun setup.`,
    );
  });
  if (config.interface.kind === 'cli') {
    return {
      kind: 'cli',
      identity,
      runtime,
      command,
      args: [],
      inspection: { kind: 'cli', command },
      ...(source ? { source } : {}),
    };
  }
  if (config.interface.kind !== 'mcp-stdio') {
    throw new Error('Expected a stdio MCP server.');
  }
  const args = config.interface.args ?? [];
  return {
    kind: 'mcp-stdio',
    identity,
    runtime,
    command,
    args,
    name: config.interface.server_name,
    inspection: await inspectStdioCandidate(config, runtime, input.environment),
    ...(source ? { source } : {}),
  };
};
