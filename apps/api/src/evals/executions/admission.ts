import {
  secretReferences,
  observationSecretMatches,
  observationSecretReference,
} from '../secrets.ts';
import type { Transaction } from '../../database/connection.ts';
import { and, eq } from 'drizzle-orm';
import { secrets } from '../database/tables/secrets.ts';
import {
  type inputManifestSchema,
  modelRouteForAgent,
  evalAgentCredentialEnv,
  type EvalConfig,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { ApiError } from '@malm/contracts';
import {
  secretCredentials,
  environmentCredentials,
  type CredentialBlocker,
} from './credentials.ts';
import { BUILDER_INTERFACE_KINDS } from './controller/preparation/interface-kinds.ts';

const requireSupportedInterface = (config: EvalConfig) => {
  if (!BUILDER_INTERFACE_KINDS.includes(config.interface.kind)) {
    throw new ApiError(
      400,
      'EXECUTION_PROFILE_UNAVAILABLE',
      `This server cannot run ${config.interface.kind} evals yet. Set interface.kind to "cli" with a published package or an uploaded Linux executable, "mcp-stdio" with a published package, "mcp-http" for a remote server, or "plugin" with an npm package, Git commit, marketplace plugin or uploaded folder.`,
    );
  }
};

const anAgentUsesSecret = (config: EvalConfig) =>
  config.agents.some((agent) => {
    const binding = config.env?.[evalAgentCredentialEnv(agent)];
    return binding !== undefined && 'secret' in binding;
  });

const requireSupportedSecrets = (config: EvalConfig) => {
  const references = secretReferences(config);
  if (
    config.connection_check ||
    (references.length > 0 &&
      ((config.interface.kind !== 'mcp-stdio' && config.interface.kind !== 'mcp-http') ||
        anAgentUsesSecret(config)))
  ) {
    throw new ApiError(
      400,
      'EXECUTION_PROFILE_UNAVAILABLE',
      'Kubernetes Secrets support static environment values for stdio and HTTP MCP.',
    );
  }
};

const requireMcpHttpAuth = (config: EvalConfig) => {
  if (config.interface.kind !== 'mcp-http' || !config.interface.auth) {
    return;
  }
  const binding = config.env?.[config.interface.auth.key_env];
  if (!binding || !('secret' in binding)) {
    throw new ApiError(
      400,
      'EXECUTION_PROFILE_UNAVAILABLE',
      `MCP header authentication needs ${config.interface.auth.key_env} to reference a Secret for the MCP server's origin. Run malm eval setup to select one.`,
    );
  }
};

const requireCodexMcpAuth = (config: EvalConfig) => {
  if (config.interface.kind === 'mcp-http' && config.interface.auth) {
    const { header, prefix = '' } = config.interface.auth;
    // Codex sends an environment variable only as a Bearer token or a whole header value.
    const bearer = header.toLowerCase() === 'authorization' && prefix === 'Bearer ';
    if (!bearer && prefix !== '' && config.agents.some((agent) => agent.kind === 'codex')) {
      throw new ApiError(
        400,
        'EXECUTION_PROFILE_UNAVAILABLE',
        'Codex can send the MCP credential only as an Authorization header with the "Bearer " prefix, or as a header value with no prefix. Change auth.prefix or remove the Codex agent.',
      );
    }
  }
};

const requireSupportedSource = (config: EvalConfig) => {
  // A plugin Git source is fetched and snapshotted inside the disk-limited builder; it never builds.
  if (config.source?.kind === 'git-repository' && config.interface.kind !== 'plugin') {
    throw new ApiError(
      400,
      'EXECUTION_PROFILE_UNAVAILABLE',
      'Git checkout preparation is unavailable until its writable storage has an enforced disk limit. Submit a published package or native executable instead.',
    );
  }
  if (config.source?.kind === 'go' || config.source?.kind === 'cargo') {
    throw new ApiError(
      400,
      'EXECUTION_PROFILE_UNAVAILABLE',
      "Go and Cargo sources aren't supported on the local server yet; use npm, PyPI or an uploaded local executable.",
    );
  }
};

const requireStdioPackageSource = (config: EvalConfig) => {
  if (
    config.interface.kind === 'mcp-stdio' &&
    config.source?.kind !== 'npm' &&
    config.source?.kind !== 'pypi'
  ) {
    throw new ApiError(
      400,
      'EXECUTION_PROFILE_UNAVAILABLE',
      'A stdio MCP server needs a published npm or PyPI package as its source on this server.',
    );
  }
};

const requireSupportedAgents = (config: EvalConfig) => {
  try {
    for (const agent of config.agents) {
      modelRouteForAgent(agent);
    }
  } catch {
    throw new ApiError(
      400,
      'EXECUTION_PROFILE_UNAVAILABLE',
      'Hosted agents require a supported provider and API-key authentication.',
    );
  }
};

export const requireSupportedProfile = (config: EvalConfig) => {
  requireSupportedInterface(config);
  requireSupportedSecrets(config);
  requireMcpHttpAuth(config);
  requireCodexMcpAuth(config);
  requireSupportedSource(config);
  requireStdioPackageSource(config);
  requireSupportedAgents(config);
};
export const requireDeclaredSource = (
  config: EvalConfig,
  manifest: z.infer<typeof inputManifestSchema>,
) => {
  const source = config.source;
  if (source?.kind !== 'local') {
    return;
  }
  if (config.interface.kind === 'plugin') {
    if (!manifest.files.some((file) => file.path.startsWith(`${source.path}/`))) {
      throw new ApiError(
        409,
        'EVALUATION_SOURCE_INPUT_MISSING',
        'Upload and seal the declared plugin folder before submitting.',
      );
    }
    return;
  }
  if (!manifest.files.some((file) => file.path === source.path && file.bytes > 0)) {
    throw new ApiError(
      409,
      'EVALUATION_SOURCE_INPUT_MISSING',
      'Upload and seal the declared executable before submitting.',
    );
  }
};

export const executionResourcesFor = (config: EvalConfig, trialCount: number) => {
  const concurrency = Math.min(config.settings.concurrency, trialCount);
  return {
    concurrency,
    cpu_millis: 1000,
    memory_mib: 1792,
    disk_mib: 1024,
    pids: 256,
    timeout_seconds: 0,
  };
};

/** The controller reads its own pinned observer row; refuse an unusable one at submit. */
const observationSecretBlockers = async (client: Transaction, config: EvalConfig) => {
  const blockers: CredentialBlocker[] = [];
  for (const reference of observationSecretReference(config)) {
    if (!reference.id || !reference.revision) {
      blockers.push({
        code: 'SECRET_REQUIRED',
        message: `Observer secret ${reference.secret} is not synchronized. Select it with malm eval setup before execution.`,
      });
      continue;
    }
    const [row] = await client
      .select({
        name: secrets.name,
        use: secrets.use,
        status: secrets.status,
        auth: secrets.auth,
        destinations: secrets.destinations,
      })
      .from(secrets)
      .where(and(eq(secrets.id, reference.id), eq(secrets.revision, reference.revision)))
      .for('share');
    if (!row || !observationSecretMatches(row, reference, config)) {
      blockers.push({
        code: 'SECRET_CHANGED',
        message: `Observer secret ${reference.secret} is missing, changed or inactive, or shares the agent credential. Select a separate active static Secret for https://api.linear.app with malm eval setup.`,
      });
    }
  }
  return blockers;
};

/** `models` is undefined when the server does not declare its gateway models. */
export const modelAccessBlockers = (
  models: readonly string[] | undefined,
  config: Pick<EvalConfig, 'agents'>,
): CredentialBlocker[] => {
  if (models === undefined) {
    return [];
  }
  if (models.length === 0) {
    const providers = [
      ...new Set(
        config.agents.flatMap((agent) => {
          try {
            return [modelRouteForAgent(agent).provider];
          } catch {
            return []; // requireSupportedProfile reports an unsupported agent
          }
        }),
      ),
    ];
    return [
      {
        code: 'AI_PROVIDER_MISSING',
        message: `No AI provider credential is set${providers.length ? ` for ${providers.join(', ')}` : ''}, so this server cannot run trials. Run malm ai-providers to add an API key or a Claude plan.`,
      },
    ];
  }
  let wireModels: string[];
  try {
    wireModels = [...new Set(config.agents.map((agent) => modelRouteForAgent(agent).model))];
  } catch {
    return []; // requireSupportedProfile reports an unsupported agent
  }
  const unserved = wireModels.filter((model) => !models.includes(model));
  return unserved.map((model) => ({
    code: 'MODEL_NOT_ALLOWED',
    message: `This server's model gateway does not serve ${model}. It serves: ${models.join(', ')}. Change the agent model in eval.json and run malm eval setup again.`,
  }));
};

/** Plan agents never review themselves: reviews and analysis use any served review model. */
export const noReviewModelMessage = (subject: 'expectations' | 'analysis') =>
  `Claude plan authentication cannot run AI-reviewed ${subject} on a server with no review model. ${subject === 'expectations' ? 'Remove the expectations, or run' : 'Run'} malm server up with ANTHROPIC_API_KEY, OPENAI_API_KEY or DEEPSEEK_API_KEY set.`;

export const executionCredentialReadiness = async (client: Transaction, config: EvalConfig) => {
  const { connected, unsupported } = await secretCredentials(client, config);
  const credentials = [...connected, ...environmentCredentials(config)];
  return {
    credentials,
    blockers: [
      ...unsupported,
      ...(await observationSecretBlockers(client, config)),
      ...credentialBlockers(credentials),
    ],
  };
};

const credentialBlockers = (
  credentials: {
    source: string;
    configured: boolean | null;
    enabled: boolean | null;
    reference: string;
  }[],
) =>
  credentials
    .filter(
      (item) => item.source !== 'operator_model_gateway' && (!item.configured || !item.enabled),
    )
    .map((item): CredentialBlocker => ({
      code: item.source === 'customer_secret' ? 'SECRET_NOT_READY' : 'SECRET_REFERENCE_UNAVAILABLE',
      message:
        item.source === 'customer_secret'
          ? `Secret ${item.reference} is missing, changed, disabled or unauthorized. Select and authorize the intended secret with malm eval setup; no execution was submitted.`
          : `Required reference ${item.reference} is not a Secret. Add it as a Secret with malm secrets add --use trial, or use a Secret reference.`,
    }));
