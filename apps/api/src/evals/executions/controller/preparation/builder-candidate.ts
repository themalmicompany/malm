import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { JsonInput } from '@malm/contracts';
import {
  agentPluginFormats,
  type EvalConfig,
  type PluginFormat,
  type preparationBuilderResultSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';

type BuilderOutput = Pick<
  z.infer<typeof preparationBuilderResultSchema>,
  'candidate' | 'config_digest'
>;
type Candidate = BuilderOutput['candidate'];
type Target = EvalConfig['interface'];
type ExpectedCandidate = {
  target: Target;
  source: EvalConfig['source'];
  base: { image_id: string; installations: readonly string[] };
  platform: string;
  local?: { sha256: string };
};

const sameJson = (left: JsonInput, right: JsonInput) =>
  canonicalJson(toJsonValue(left)).hash === canonicalJson(toJsonValue(right)).hash;

/** The image, platform and agent installations every candidate kind must carry. */
const runtimeMatches = (output: BuilderOutput, expected: ExpectedCandidate) =>
  output.candidate.runtime.image_id === output.config_digest &&
  output.candidate.runtime.platform === expected.platform &&
  sameJson(output.candidate.runtime.agent_installations, expected.base.installations);

const identityMatchesSource = (
  identity: { sha256?: string | undefined; version?: string | undefined },
  source: NonNullable<EvalConfig['source']>,
  local: ExpectedCandidate['local'],
) =>
  !(local !== undefined && identity.sha256 !== local.sha256) &&
  !(source.kind === 'download' && identity.sha256 !== source.sha256) &&
  !('version' in source && identity.version !== source.version);

/** Whether a built package or executable is exactly the requested source. */
const sourceMatches = (candidate: Candidate, expected: ExpectedCandidate) =>
  expected.source !== undefined &&
  'source' in candidate &&
  sameJson(candidate.source, expected.source) &&
  identityMatchesSource(candidate.identity, expected.source, expected.local);

const remoteMcpMatches = (candidate: Candidate, target: Extract<Target, { kind: 'mcp-http' }>) =>
  candidate.kind === 'mcp-http' &&
  candidate.runtime.cli_recorder === undefined &&
  candidate.name === target.server_name &&
  candidate.url === target.url &&
  sameJson(candidate.auth ?? null, target.auth ?? null);

const stdioMcpMatches = (candidate: Candidate, target: Extract<Target, { kind: 'mcp-stdio' }>) =>
  candidate.kind === 'mcp-stdio' &&
  candidate.runtime.cli_recorder === undefined &&
  candidate.name === target.server_name &&
  candidate.command === target.command &&
  sameJson(candidate.args, target.args ?? []);

type PluginTarget = Extract<Target, { kind: 'plugin' }>;
type PluginCandidate = Extract<Candidate, { kind: 'plugin' }>;

const pluginLayoutMatches = (candidate: PluginCandidate, target: PluginTarget) =>
  candidate.root === '/opt/malm/plugin' &&
  (target.format === undefined || candidate.format === target.format) &&
  candidate.entry === target.entry;

const pluginRecorderMatches = (
  recorder: Candidate['runtime']['cli_recorder'],
  target: PluginTarget,
  base: ExpectedCandidate['base'],
) => {
  const commands = target.commands ?? [];
  return commands.length === 0
    ? recorder === undefined
    : recorder?.base_image_id === base.image_id && sameJson(recorder.commands, commands);
};

const pluginSourceKinds = new Set(['npm', 'git-repository', 'marketplace', 'local']);

/** The commit a Git or marketplace plugin is pinned to. */
const pinnedCommit = (source: NonNullable<EvalConfig['source']>) =>
  source.kind === 'git-repository'
    ? source.revision
    : source.kind === 'marketplace'
      ? source.marketplace.revision
      : undefined;

/** Whether a plugin candidate is the requested source, at its pinned commit, with a digest. */
const pluginSourceMatches = (
  candidate: PluginCandidate,
  source: NonNullable<EvalConfig['source']>,
) =>
  sameJson(candidate.source, source) &&
  // A folder plugin's identity is its snapshot digest, not the streamed bundle's.
  identityMatchesSource(candidate.identity, source, undefined) &&
  candidate.identity.commit === pinnedCommit(source) &&
  candidate.identity.sha256 !== undefined;

const pluginMatches = (candidate: Candidate, target: PluginTarget, expected: ExpectedCandidate) => {
  const { source } = expected;
  if (!source || !pluginSourceKinds.has(source.kind) || candidate.kind !== 'plugin') {
    return false;
  }
  return (
    pluginLayoutMatches(candidate, target) &&
    pluginSourceMatches(candidate, source) &&
    pluginRecorderMatches(candidate.runtime.cli_recorder, target, expected.base)
  );
};

const cliMatches = (
  candidate: Candidate,
  target: Extract<Target, { kind: 'cli' }>,
  base: ExpectedCandidate['base'],
) =>
  candidate.kind === 'cli' &&
  candidate.command === target.command &&
  candidate.inspection.command === target.command &&
  candidate.runtime.cli_recorder?.base_image_id === base.image_id &&
  candidate.runtime.cli_recorder.commands.length === 1 &&
  candidate.runtime.cli_recorder.commands[0] === target.command;

/** Whether the candidate is the requested interface, dispatched by its kind. */
const interfaceMatches = (candidate: Candidate, expected: ExpectedCandidate) => {
  const { target } = expected;
  if (target.kind === 'mcp-http') {
    return remoteMcpMatches(candidate, target);
  }
  const sourceMatch = sourceMatches(candidate, expected);
  if (target.kind === 'mcp-stdio') {
    return sourceMatch && stdioMcpMatches(candidate, target);
  }
  if (target.kind === 'plugin') {
    return pluginMatches(candidate, target, expected);
  }
  return sourceMatch && cliMatches(candidate, target, expected.base);
};

/** Whether the builder's candidate is exactly the runtime the controller asked for. */
export const candidateMatchesRequest = (output: BuilderOutput, expected: ExpectedCandidate) =>
  runtimeMatches(output, expected) && interfaceMatches(output.candidate, expected);

export const requirePluginRequest = (
  source: { kind: string } | undefined,
  agents: { kind: keyof typeof agentPluginFormats }[],
  format: PluginFormat | undefined,
) => {
  if (!pluginSourceKinds.has(source?.kind ?? '')) {
    throw new Error(
      'The dedicated builder loads a plugin from a pinned npm package, a public Git commit, a Claude Code marketplace commit or an uploaded folder.',
    );
  }
  for (const agent of agents) {
    if (format !== undefined && !agentPluginFormats[agent.kind].includes(format)) {
      throw new Error(
        `${agent.kind} cannot natively load ${format} plugins in this evaluator. Select a compatible agent or its native package format; no components were converted or omitted.`,
      );
    }
  }
};

/** Refuse a builder candidate that is not exactly the runtime the controller requested. */
export const requireRequestedCandidate = (
  output: BuilderOutput,
  expected: ExpectedCandidate,
  agents: { kind: keyof typeof agentPluginFormats }[],
) => {
  if (!candidateMatchesRequest(output, expected)) {
    throw new Error('Preparation builder candidate differs from the requested runtime.');
  }
  if (output.candidate.kind === 'plugin') {
    // The format may have been detected from the package, so it is checked once it is known.
    requirePluginRequest(expected.source, agents, output.candidate.format);
  }
};
