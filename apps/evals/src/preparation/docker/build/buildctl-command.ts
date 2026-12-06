import { isAbsolute } from 'node:path';
import { buildctlGitSourceArguments } from './git-source.ts';

type Platform = 'linux/amd64' | 'linux/arm64';
type Layout = { directory: string; digest: string };

/** The producer talks to BuildKit only over a private Unix socket; tcp is refused. */
const unixSocket = /^unix:\/\/\/[a-zA-Z0-9_./-]+$/u;

export const buildctlBuildArguments = (
  input: {
    address: string;
    platform: Platform;
    dockerfileDirectory: string;
    context: string;
    output: string;
  } & (
    | {
        target: 'candidate';
        base: Layout;
        metadata: string;
        git?: Parameters<typeof buildctlGitSourceArguments>[0];
      }
    | { target: 'malm-probe-output'; candidate: Layout; tools: Layout }
  ),
) => {
  const { address, platform, dockerfileDirectory, output } = input;
  const buildingCandidate = input.target === 'candidate';
  const layout = buildingCandidate ? input.base : input.candidate;
  const layoutName = buildingCandidate ? 'malm-base' : 'malm-candidate';
  const paths = [dockerfileDirectory, input.context, layout.directory, output];
  if (buildingCandidate) {
    paths.push(input.metadata);
  } else {
    paths.push(input.tools.directory);
  }
  if (
    !unixSocket.test(address) ||
    !/^linux\/(?:amd64|arm64)$/u.test(platform) ||
    !/^sha256:[a-f0-9]{64}$/u.test(layout.digest) ||
    (!buildingCandidate && !/^sha256:[a-f0-9]{64}$/u.test(input.tools.digest)) ||
    paths.some((path) => !isAbsolute(path) || /[\0\r\n]/u.test(path)) ||
    /[",]/u.test(output)
  ) {
    throw new Error('Invalid scoped preparation build arguments.');
  }
  return [
    '--addr',
    address,
    'build',
    '--frontend',
    'dockerfile.v0',
    '--local',
    `dockerfile=${dockerfileDirectory}`,
    '--local',
    `context=${input.context}`,
    '--opt',
    `platform=${platform}`,
    '--opt',
    `target=${input.target}`,
    '--oci-layout',
    `${layoutName}=${layout.directory}`,
    '--opt',
    `context:${layoutName}=oci-layout://${layoutName}@${layout.digest}`,
    ...(buildingCandidate
      ? [
          '--metadata-file',
          input.metadata,
          ...(input.git ? buildctlGitSourceArguments(input.git) : []),
        ]
      : [
          '--oci-layout',
          `malm-tools=${input.tools.directory}`,
          '--opt',
          `context:malm-tools=oci-layout://malm-tools@${input.tools.digest}`,
          '--no-cache',
        ]),
    '--output',
    `type=${buildingCandidate ? 'oci,oci-mediatypes=true' : 'tar'},dest=${output}`,
  ];
};
