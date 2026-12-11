import { parseJson } from '@malm/contracts';
import { mcpToolListSchema, type EvalConfig, type PreparedEvalRuntime } from '@malm/eval-contracts';

import { executePreparationDocker as execute } from '../docker/runner.ts';
import { candidateEnvironmentNames, resolveCandidateEnvironment } from './candidate-environment.ts';

const toolsFromOutput = (output: string) => {
  try {
    return mcpToolListSchema.parse(parseJson(output)).tools;
  } catch {
    throw new Error('MCP readiness check returned an invalid tool list.');
  }
};

export const deferPodMcpDiscovery = () => ({
  kind: 'mcp' as const,
  tools: [],
  discovery: 'deferred' as const,
  discovery_reason: 'pod-credential-boundary' as const,
});

export const inspectStdioCandidate = async (
  config: EvalConfig,
  runtime: PreparedEvalRuntime,
  supplied?: NodeJS.ProcessEnv,
) => {
  if (config.interface.kind !== 'mcp-stdio') {
    throw new Error('Expected a stdio MCP candidate.');
  }
  if (Object.values(config.env ?? {}).some((value) => value.kind === 'secret')) {
    return { kind: 'mcp' as const, tools: [], discovery: 'deferred' as const };
  }
  if (candidateEnvironmentNames(config).length > 0) {
    return deferPodMcpDiscovery();
  }
  const { command, args = [] } = config.interface;
  const environment = resolveCandidateEnvironment(config, supplied);
  const result = await execute(
    [
      'run',
      '--rm',
      '--platform',
      runtime.platform,
      ...Object.entries(environment).flatMap(([name]) => ['--env', name]),
      runtime.image,
      'node',
      '/opt/malm/mcp-readiness-check/inspect-stdio.mjs',
      command,
      ...args,
    ],
    { env: { ...process.env, ...environment } },
  );
  return { kind: 'mcp' as const, tools: toolsFromOutput(result.stdout) };
};

/**
 * A plain URL is not a secret, so it is explicit and pod mode accepts it. A URL
 * with userinfo or a query string may carry a credential, so it stays bare like
 * the auth value and pod mode refuses it.
 */
export const mcpUrlArgument = (url: string) => {
  const parsed = new URL(url);
  return parsed.username || parsed.password || parsed.search
    ? 'MALM_MCP_URL'
    : `MALM_MCP_URL=${url}`;
};

export const inspectHttpMcp = async (input: {
  runtime: PreparedEvalRuntime;
  url: string;
  auth?: { header: string; value: string };
}) => {
  const urlArgument = mcpUrlArgument(input.url);
  if (input.auth || urlArgument === 'MALM_MCP_URL') {
    return deferPodMcpDiscovery();
  }
  const result = await execute(
    [
      'run',
      '--rm',
      '--platform',
      input.runtime.platform,
      '--env',
      urlArgument,
      input.runtime.image,
      'node',
      '/opt/malm/mcp-readiness-check/inspect-http.mjs',
    ],
    { env: { ...process.env, MALM_MCP_URL: input.url } },
  );
  return toolsFromOutput(result.stdout);
};
