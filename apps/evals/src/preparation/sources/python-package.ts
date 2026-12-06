import { createHash } from 'node:crypto';
import { copyFile, cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EvalConfig, PreparedEvalCandidate } from '@malm/eval-contracts';
import { installedPackageSchema } from './python-package.schema.ts';
import { evaluationRuntimeFile } from '../../runtime-file.ts';
import { currentPreparationDocker } from '../docker/context.ts';
import { ensureRuntimeImage } from '../runtime/build-image.ts';
import { inspectStdioCandidate } from '../interfaces/mcp.ts';

import { executePreparationDocker as execute } from '../docker/runner.ts';

export const preparePythonPackage = async (input: {
  config: EvalConfig;
  environment?: NodeJS.ProcessEnv;
  preparationDirectory: string;
}): Promise<PreparedEvalCandidate> => {
  const { config, preparationDirectory: directory } = input;
  if (config.source?.kind !== 'pypi') {
    throw new Error('Expected a Python package source.');
  }
  const source = config.source;
  const server = config.interface.kind === 'mcp-stdio' ? config.interface : undefined;
  if (config.interface.kind === 'mcp-http') {
    throw new Error('Python package preparation requires a CLI or stdio MCP interface.');
  }
  const command = config.interface.kind === 'cli' ? config.interface.command : server?.command;
  if (!command) {
    throw new Error('Python package preparation requires an installed console executable.');
  }
  const base = await ensureRuntimeImage(config, directory);
  const dockerfile = evaluationRuntimeFile('preparation/sources/python-package.Dockerfile');
  const recipe = await readFile(dockerfile, 'utf8');
  const digest = createHash('sha256')
    .update(JSON.stringify({ source, base: base.image_id, recipe }))
    .digest('hex');
  const image = `malm-python:${digest}`;
  await copyFile(dockerfile, join(directory, 'Dockerfile'));
  await cp(
    evaluationRuntimeFile('preparation/interfaces/mcp-readiness'),
    join(directory, 'mcp-readiness-check'),
    { recursive: true },
  );
  try {
    await execute([
      'build',
      '--platform',
      base.platform,
      '--tag',
      image,
      '--build-arg',
      `BASE_IMAGE=${base.image}`,
      '--build-arg',
      `PACKAGE=${source.package}`,
      '--build-arg',
      `VERSION=${source.version}`,
      '--build-arg',
      `COMMAND=${command}`,
      directory,
    ]);
  } catch {
    throw new Error(
      `Could not install ${source.package}==${source.version} and executable ${command}. This source supports public PyPI wheels compatible with the image's Python 3.11/Linux platform, not source builds or private indexes. Check the exact version, executable, Docker and network access, then retry setup.`,
    );
  }
  const probe = [
    'run',
    '--rm',
    ...(currentPreparationDocker()?.runner === 'pod' ? ['--network', 'none'] : []),
    image,
  ];
  const metadata = await execute([
    ...probe,
    'python',
    '-c',
    'import importlib.metadata as m,json,sys; d=m.distribution(sys.argv[1]); print(json.dumps({"name":d.metadata["Name"],"version":d.version}))',
    source.package,
  ]);
  const identity = installedPackageSchema.parse(JSON.parse(metadata.stdout));
  const report = await execute([...probe, 'cat', '/opt/malm/python-installation.json']);
  await writeFile(join(directory, 'python-installation.json'), report.stdout, { mode: 0o600 });
  const inspected = await execute(['image', 'inspect', '--format', '{{.Id}}', image]);
  const runtime = { ...base, image, image_id: inspected.stdout.trim() };
  if (config.interface.kind === 'cli') {
    return {
      kind: 'cli',
      identity,
      runtime,
      command,
      args: [],
      inspection: { kind: 'cli', command },
    };
  }
  if (!server) {
    throw new Error('Python MCP requires a stdio server.');
  }
  return {
    kind: 'mcp-stdio',
    identity,
    runtime,
    command,
    args: server.args ?? [],
    name: server.server_name,
    inspection: await inspectStdioCandidate(config, runtime, input.environment),
  };
};
