import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EvalConfig, EvalBuild } from '@malm/eval-contracts';
import { ensureRuntimeImage } from '../runtime/build-image.ts';
import {
  buildSourceImage,
  buildToolchains,
  mcpReadinessRecipe,
} from '../runtime/build-source-image.ts';
import { candidateCommand, inspectBuiltCandidate } from '../interfaces/inspect-built-candidate.ts';
import { snapshotProject } from './snapshot-project.ts';

const run = (command: string, args: string[]) => `RUN ${JSON.stringify([command, ...args])}`;

export const buildRecipe = (
  build: EvalBuild,
  command: string,
  baseImage: string,
  project = 'project/',
  finalStage = '',
): string => {
  const final = `FROM ${baseImage}${finalStage}\nUSER root\nRUN ! command -v ${command}\n`;
  if (build.kind === 'node') {
    const manager = build.package_manager;
    return `FROM ${baseImage} AS build
USER root
${manager === 'pnpm' ? 'RUN npm install --global --ignore-scripts pnpm@11.21.0' : ''}
WORKDIR /project
COPY ${project} ./
${run('test', ['-f', manager === 'npm' ? 'package-lock.json' : 'pnpm-lock.yaml'])}
${run(manager, manager === 'npm' ? ['ci', '--no-audit', '--no-fund'] : ['install', '--frozen-lockfile'])}
${build.script ? run(manager, ['run', build.script]) : ''}
RUN mkdir /candidate && npm pack --ignore-scripts --pack-destination /candidate && mv /candidate/*.tgz /candidate/package.tgz
${final}
COPY --from=build /candidate/package.tgz /opt/malm/project-package.tgz
RUN npm install --global --foreground-scripts --no-audit --no-fund /opt/malm/project-package.tgz
${mcpReadinessRecipe}`;
  }
  if (build.executable !== command) {
    throw new Error('source.build.executable must match the configured CLI or stdio MCP command.');
  }
  if (build.kind === 'python') {
    // Keep the environment in place: Python console scripts point into its bin directory.
    return `FROM ${baseImage}${finalStage}
USER root
RUN ! command -v ${command}
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv && rm -rf /var/lib/apt/lists/*
COPY ${project} /opt/malm/project/
RUN python3 -m venv /opt/malm/candidate-python
RUN /opt/malm/candidate-python/bin/python -m pip --isolated install --index-url https://pypi.org/simple --report /opt/malm/python-installation.json /opt/malm/project
ENV PATH="/opt/malm/candidate-python/bin:$PATH"
${run('test', ['-x', `/opt/malm/candidate-python/bin/${command}`])}
${mcpReadinessRecipe}`;
  }
  const toolchain = build.kind === 'binary' ? baseImage : buildToolchains[build.kind];
  return `FROM ${toolchain} AS build
USER root
${build.kind === 'go' ? 'ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=https://proxy.golang.org GOSUMDB=sum.golang.org' : ''}
WORKDIR /project
COPY ${project} ./
${build.commands.map(({ command: executable, args }) => run(executable, args)).join('\n')}
${run('test', ['-f', build.output])}
${run('test', ['-x', build.output])}
${final}
COPY --from=build ${JSON.stringify([`/project/${build.output}`, `/opt/malm/candidate-bin/${command}`])}
RUN ldd /opt/malm/candidate-bin/${command} > /tmp/candidate-libraries.txt 2>&1; ! grep -q 'not found' /tmp/candidate-libraries.txt
ENV PATH="/opt/malm/candidate-bin:$PATH"
${mcpReadinessRecipe}`;
};

/** Pinned Git checkouts use the snapshot/build path. */
export const buildProject = async (input: {
  config: EvalConfig;
  environment?: NodeJS.ProcessEnv;
  projectDirectory: string;
  preparationDirectory: string;
  commit?: string;
}) => {
  const { config, preparationDirectory: directory } = input;
  const source = config.source;
  if (source?.kind !== 'git-repository' || !source.build) {
    throw new Error('Expected a project source.');
  }
  const snapshot = await snapshotProject(
    input.projectDirectory,
    source.include,
    join(directory, 'project'),
  );
  await writeFile(join(directory, 'project-snapshot.json'), JSON.stringify(snapshot, null, 2), {
    mode: 0o600,
  });
  const command = candidateCommand(config);
  const base = await ensureRuntimeImage(config, directory);
  const recipe = buildRecipe(source.build, command, base.image);
  const runtime = await buildSourceImage({ directory, base, recipe });
  return inspectBuiltCandidate({
    ...(input.environment ? { environment: input.environment } : {}),
    config,
    runtime,
    identity: {
      name: command,
      sha256: snapshot.sha256,
      ...(input.commit ? { commit: input.commit } : {}),
    },
  });
};
