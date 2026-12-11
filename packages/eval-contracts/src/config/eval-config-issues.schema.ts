import { z } from 'zod';
import { pluginSourceKinds } from './eval-source.schema.ts';

const evalConfigRefineInputSchema = z.object({
  agents: z.array(z.object({ auth: z.object({ key_env: z.string() }) })),
  env: z.record(z.string(), z.object({ kind: z.string() })).optional(),
  settings: z.object({ repetitions: z.number() }),
  interface: z.object({ kind: z.string(), commands: z.array(z.string()).optional() }),
  source: z
    .object({ kind: z.string(), build: z.unknown().optional(), include: z.unknown().optional() })
    .optional(),
  scenarios: z.array(
    z.object({
      id: z.string(),
      requirements: z.array(z.unknown()).optional(),
    }),
  ),
});

const cliRequirementMatchSchema = z.object({
  kind: z.literal('cli'),
  match: z.object({ any_of: z.array(z.object({ prefix: z.array(z.string()) })) }),
});

type RefineInput = z.infer<typeof evalConfigRefineInputSchema>;

const trialCountIssues = (config: RefineInput, context: z.RefinementCtx) => {
  const trials = config.scenarios.length * config.agents.length * config.settings.repetitions;
  if (!Number.isSafeInteger(trials)) {
    context.addIssue({
      code: 'custom',
      path: ['settings', 'repetitions'],
      message:
        'Reduce scenarios × agents × settings.repetitions so the trial count fits a safe integer.',
    });
  }
};

const missingSourceMessage = (kind: RefineInput['interface']['kind']) => {
  if (kind === 'cli') {
    return 'CLI evaluations require source: declare the CLI package or executable.';
  }
  if (kind === 'plugin') {
    return 'Plugin evaluations require source: declare a pinned npm package, Git commit, marketplace plugin or local folder.';
  }
  return 'Stdio MCP requires a source so Malm can install its server in the evaluation runtime.';
};

const sourceIssues = (config: RefineInput, context: z.RefinementCtx) => {
  const { interface: target, source } = config;
  if (target.kind !== 'mcp-http' && source === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['source'],
      message: missingSourceMessage(target.kind),
    });
  }
  if (source?.kind === 'git-repository' && !source.build && target.kind !== 'plugin') {
    context.addIssue({
      code: 'custom',
      path: ['source', 'build'],
      message:
        'Add source.build for this executable Git source, or declare interface.kind plugin to load packaged files.',
    });
  }
};

const gitBuildIssues = ({ source }: RefineInput, context: z.RefinementCtx) => {
  if (source?.kind === 'git-repository' && source.build && !source.include) {
    context.addIssue({
      code: 'custom',
      path: ['source', 'include'],
      message: 'Add source.include to list the project files the build uses.',
    });
  }
};

const marketplaceIssues = (
  { interface: target, source }: RefineInput,
  context: z.RefinementCtx,
) => {
  if (target.kind !== 'plugin' && source?.kind === 'marketplace') {
    context.addIssue({
      code: 'custom',
      path: ['source', 'kind'],
      message: 'Marketplace sources load plugins: set interface.kind to plugin.',
    });
  }
};

const pluginSourceIssues = (config: RefineInput, context: z.RefinementCtx) => {
  const { interface: target, source } = config;
  if (target.kind !== 'plugin' || !source) {
    return;
  }
  if (!pluginSourceKinds.has(source.kind)) {
    context.addIssue({
      code: 'custom',
      path: ['source'],
      message:
        'Change source.kind to npm, git-repository, marketplace or local for a plugin interface.',
    });
  }
  if (source.kind === 'git-repository' && source.build) {
    context.addIssue({
      code: 'custom',
      path: ['source', 'build'],
      message: 'Remove source.build: plugin Git sources load packaged files without building.',
    });
  }
};

const agentEnvIssues = (config: RefineInput, context: z.RefinementCtx) => {
  config.agents.forEach((agent, index) => {
    if (config.env?.[agent.auth.key_env]?.kind !== 'env') {
      context.addIssue({
        code: 'custom',
        path: ['agents', index, 'auth'],
        message: 'Declare this variable under env as an environment reference.',
      });
    }
  });
};

const pluginRequirementIssues = (
  config: RefineInput,
  scenarioIndex: number,
  context: z.RefinementCtx,
) => {
  if (config.interface.kind !== 'plugin') {
    return;
  }
  const commands = config.interface.commands ?? [];
  config.scenarios[scenarioIndex]?.requirements?.forEach((requirement, requirementIndex) => {
    const match = cliRequirementMatchSchema.safeParse(requirement);
    const recorded = match.data?.match.any_of.some((alternative) =>
      commands.includes(alternative.prefix[0] ?? ''),
    );
    if (match.success && !recorded) {
      context.addIssue({
        code: 'custom',
        path: ['scenarios', scenarioIndex, 'requirements', requirementIndex],
        message:
          'Declare plugin CLI requirement executables under interface.commands so their invocations can be recorded.',
      });
    }
  });
};

const scenarioIssues = (config: RefineInput, context: z.RefinementCtx) => {
  const ids = new Set<string>();
  config.scenarios.forEach((scenario, index) => {
    pluginRequirementIssues(config, index, context);
    if (ids.has(scenario.id)) {
      context.addIssue({
        code: 'custom',
        path: ['scenarios', index, 'id'],
        message: 'Duplicate scenario id. Give each scenario a unique id.',
      });
    }
    ids.add(scenario.id);
  });
};

/** Object-level rules shared by the authored, request and stored configuration. */
export const evalConfigIssues = (rawConfig: unknown, context: z.RefinementCtx) => {
  const parsedConfig = evalConfigRefineInputSchema.safeParse(rawConfig);
  if (!parsedConfig.success) {
    return;
  }
  for (const issues of [
    trialCountIssues,
    sourceIssues,
    gitBuildIssues,
    marketplaceIssues,
    pluginSourceIssues,
    agentEnvIssues,
    scenarioIssues,
  ]) {
    issues(parsedConfig.data, context);
  }
};
