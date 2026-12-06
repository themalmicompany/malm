import { v4 as randomUUID } from 'uuid';
import { cp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PreparedEvalRuntime } from '@malm/eval-contracts';
import { evaluationRuntimeFile } from '../../runtime-file.ts';
import { runBuildCommand } from './run-build-command.ts';

import { executePreparationDocker as execute } from '../docker/runner.ts';

/** Source recipes supply build stages; every final image retains the selected agents. */
export const buildSourceImage = async (input: {
  directory: string;
  base: PreparedEvalRuntime;
  recipe: string;
}): Promise<PreparedEvalRuntime> => {
  const image = `malm-source:${randomUUID()}`;
  await cp(
    evaluationRuntimeFile('preparation/interfaces/mcp-readiness'),
    join(input.directory, 'mcp-readiness-check'),
    { recursive: true },
  );
  await writeFile(join(input.directory, 'Dockerfile'), input.recipe, { mode: 0o600 });
  // A Git checkout may contain unselected files. Only the reviewed snapshot is a build input.
  await writeFile(
    join(input.directory, '.dockerignore'),
    '**\n!Dockerfile\n!project/\n!project/**\n!mcp-readiness-check/\n!mcp-readiness-check/**\n',
    { mode: 0o600 },
  );
  await runBuildCommand(
    'docker',
    ['build', '--platform', input.base.platform, '--tag', image, input.directory],
    join(input.directory, 'build.log'),
  );
  const inspected = await execute(['image', 'inspect', '--format', '{{.Id}}', image]);
  return { ...input.base, image, image_id: inspected.stdout.trim() };
};

export const mcpReadinessRecipe = `
COPY mcp-readiness-check/ /opt/malm/mcp-readiness-check/
RUN cd /opt/malm/mcp-readiness-check && npm install --ignore-scripts --no-audit --no-fund
USER malm
WORKDIR /workspace
`;

// Debian Bookworm matches the shared runtime's libc; toolchains stay out of final images.
// Docker Hub's anonymous limit is shared by every CRACI run, so every base comes from the mirror.
export const buildToolchains = {
  go: 'mirror.gcr.io/library/golang:1.27-bookworm',
  rust: 'mirror.gcr.io/library/rust:1.85.1-bookworm',
} as const;
