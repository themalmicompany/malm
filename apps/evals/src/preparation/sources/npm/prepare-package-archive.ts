import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { parseJson, sha256 } from '@malm/contracts';
import { type EvalConfig, type PreparedEvalCandidate } from '@malm/eval-contracts';
import { list } from 'tar';
import { npmPackageDetailsSchema } from './prepare-package-archive.schema.ts';

import { buildNpmArchiveImage, ensureRuntimeImage } from '../../runtime/build-image.ts';
import { inspectStdioCandidate } from '../../interfaces/mcp.ts';

export const prepareNpmCandidate = async (input: {
  config: EvalConfig;
  environment?: NodeJS.ProcessEnv;
  preparationDirectory: string;
}): Promise<PreparedEvalCandidate> => {
  const stdioServer =
    input.config.interface.kind === 'mcp-stdio' ? input.config.interface : undefined;
  if (input.config.interface.kind === 'mcp-http') {
    throw new Error('npm archive preparation cannot be used with HTTP MCP.');
  }
  const command =
    input.config.interface.kind === 'cli' ? input.config.interface.command : stdioServer?.command;
  if (!command) {
    throw new Error('MCP stdio command is required.');
  }
  const archive = resolve(input.preparationDirectory, 'candidate.tgz');
  const archiveBytes = await readFile(archive);
  let contents: string | undefined;
  await list({
    file: archive,
    onEntry: async (entry) => {
      if (entry.path === 'package/package.json') {
        contents = await entry.text();
      }
    },
  });
  if (contents === undefined) {
    throw new Error('npm archive has no package/package.json.');
  }
  let packageJson: ReturnType<typeof parseJson>;
  try {
    packageJson = parseJson(contents);
  } catch {
    throw new Error('npm archive package.json is invalid JSON.');
  }
  const packageDetails = npmPackageDetailsSchema.safeParse(packageJson);
  if (!packageDetails.success) {
    throw new Error('npm archive package.json needs non-empty package name and version fields.');
  }
  if (
    input.config.source?.kind === 'npm' &&
    (packageDetails.data.name !== input.config.source.package ||
      packageDetails.data.version !== input.config.source.version)
  ) {
    throw new Error(
      'Downloaded npm archive does not match the requested package and exact version. No candidate was prepared. Check source.package and source.version, then retry setup.',
    );
  }
  const checksum = sha256(archiveBytes);
  const baseImage = await ensureRuntimeImage(input.config, input.preparationDirectory);
  const runtime = await buildNpmArchiveImage({
    directory: input.preparationDirectory,
    command,
    recordCli: input.config.interface.kind === 'cli',
    baseImage,
  });
  const identity = { ...packageDetails.data, sha256: checksum };
  if (input.config.interface.kind === 'cli') {
    return {
      kind: 'cli',
      identity,
      inspection: { kind: 'cli', command: input.config.interface.command },
      runtime,
      command: input.config.interface.command,
      args: [],
    };
  }
  if (!stdioServer) {
    throw new Error('MCP stdio server is required.');
  }
  const server = stdioServer;
  return {
    kind: 'mcp-stdio',
    identity,
    inspection: await inspectStdioCandidate(input.config, runtime, input.environment),
    name: server.server_name,
    runtime,
    command: server.command,
    args: server.args ?? [],
  };
};
