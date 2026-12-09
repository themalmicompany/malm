import { join } from 'node:path';
import { confirm } from '@clack/prompts';
import { parseJson } from '@malm/contracts';
import { apiOrigin } from '../api-client/client.ts';
import { resolveApiOrigin, type OriginSelection } from '../api-client/origin.ts';
import type { z } from 'zod';
import { releaseValuesSchema } from './ai-providers.schema.ts';
import { aiProviders, providerLabels, readProviderKey, type AiProvider } from './provider-key.ts';
import { listActiveExecutions } from '../server/active-executions.ts';
import { required, serverError } from '../server/failures.ts';
import { serverNamespace, serverRelease, k3dTarget } from '../server/lifecycle/names.ts';
import {
  mergeModelConfig,
  readModelConfigSecret,
  replaceModelConfigSecret,
} from '../server/lifecycle/secrets/model-config.ts';
import { helmContainer, kubectlContainer, listHelmReleases } from '../server/lifecycle/tools.ts';
import {
  buildModelGatewayConfig,
  modelConfigRevision,
  type ModelGatewayConfig,
} from '../server/model-gateway.ts';
import { installController } from '../server/lifecycle/install/install.ts';
import type { ServerPhase } from '../server/lifecycle/names.ts';
import type { runProcess } from '../server/process.ts';
import type { ServerState } from '../server/server.schema.ts';
import { readServerState, serverDirectory, withServerMutationLock } from '../server/state.ts';

type Run = typeof runProcess;

export type AiProviderSelection = OriginSelection & {
  run: Run;
  /** A release bundles its images here; a source checkout is found from the current directory. */
  packageRoot: string;
  progress: (phase: ServerPhase) => void;
  log: (message: string) => void;
};

/** Only the recorded, finished local server; another origin is refused before anything is read. */
const requireLocalServer = async (selection: OriginSelection): Promise<ServerState> => {
  const record = await readServerState();
  const requested = selection.apiOrigin ?? process.env['MALM_API_ORIGIN'];
  if (
    requested !== undefined &&
    (record === undefined || (await resolveApiOrigin(selection)) !== apiOrigin(record.origin, true))
  ) {
    throw serverError(
      'AI_PROVIDER_REMOTE_UNSUPPORTED',
      'AI providers can be managed only on the local server this machine started.',
      'Run the command without --api-origin and with MALM_API_ORIGIN unset to manage the local server.',
    );
  }
  if (record?.status !== 'ready') {
    throw serverError(
      'SERVER_NOT_READY',
      'No running local server is recorded on this machine.',
      'Run malm server up, then run this command again.',
    );
  }
  return record;
};

/** Rolling the gateway breaks model calls in flight, so refuse while any execution is unfinished. */
const refuseActiveExecutions = async (run: Run) => {
  const active = await listActiveExecutions(run, kubectlContainer(serverNamespace));
  if (active.length > 0) {
    const ids = active.map((line) => line.split(' ')[1] ?? line);
    throw serverError(
      'AI_PROVIDER_ACTIVE_EXECUTIONS',
      `Changing AI providers restarts the model gateway, and ${String(ids.length)} execution${ids.length === 1 ? ' is' : 's are'} still active: ${ids.join(', ')}.`,
      'Wait for them to finish, or stop each one with malm execution cancel --evaluation <id> --execution <id>, then run this command again.',
      { executions: active.map((line) => line.replace(' ', '/')).join(',') },
    );
  }
};

const prepareChange = async (selection: AiProviderSelection): Promise<ServerState> => {
  const record = await requireLocalServer(selection);
  await refuseActiveExecutions(selection.run);
  return record;
};

const revisionAnnotation = 'malm.io/model-config-revision';
const reloadFailedHint =
  'Check the release with malm server status and wait for any release operation to finish, then run the same command again. The provider keys already saved are kept.';

const readReleaseValues = async (run: Run) => {
  const result = required(
    await run([
      ...helmContainer(k3dTarget()),
      'get',
      'values',
      serverRelease,
      '--namespace',
      serverNamespace,
      '--output',
      'json',
    ]),
    'INSTALL_FAILED',
    'The local release values could not be read.',
    reloadFailedHint,
  );
  const parsed = releaseValuesSchema.safeParse(
    (() => {
      try {
        return parseJson(result.stdout);
      } catch {
        return null;
      }
    })(),
  );
  if (!parsed.success) {
    throw serverError(
      'INSTALL_FAILED',
      'The local release values are in a format this CLI cannot read.',
      reloadFailedHint,
    );
  }
  return parsed.data;
};

/** The newest release is deployed and already carries this revision. */
const releaseCurrent = async (
  run: Run,
  values: z.infer<typeof releaseValuesSchema>,
  revision: string,
) =>
  values.modelGateway?.podAnnotations?.[revisionAnnotation] === revision &&
  (await listHelmReleases(run, k3dTarget())).some(
    (release) => release.name === serverRelease && release.status === 'deployed',
  );

/**
 * The first `add` installs the gateway and trial controller, before any key is
 * read. The controller counts as present once the newest release values enable
 * it: when that release failed, the reload's `--reuse-values` upgrade applies
 * them again. An install interrupted earlier runs again and converges.
 */
const ensureController = async (selection: AiProviderSelection, record: ServerState) => {
  const { run } = selection;
  if (
    record.model_config_secret_created === true &&
    (await readReleaseValues(run)).controller?.enabled === true
  ) {
    return 'present' as const;
  }
  await installController(record, {
    run,
    packageRoot: selection.packageRoot,
    progress: selection.progress,
    log: selection.log,
  });
  return 'installed' as const;
};

/**
 * Roll the gateway (it reads the Secret only at startup) and tell the API the
 * served models, with one `helm upgrade --reuse-values` on the staged chart.
 * Only a deployed release with this revision is current: `helm get values` also
 * returns a failed upgrade's values, so a rerun after a failed reload reloads.
 */
const reloadGateway = async (run: Run, config: ModelGatewayConfig) => {
  const values = await readReleaseValues(run);
  const revision = modelConfigRevision(config);
  if (await releaseCurrent(run, values, revision)) {
    return 'unchanged' as const;
  }
  const served = config.providers.flatMap((route) => route.allowedModels);
  // A Claude plan's models are served but never reviewed; keep them.
  // shortcut: a plan model that is also a key's model is dropped with the key; #90 item 3 records plan state.
  const reviewed = new Set(values.api?.reviewModels ?? []);
  const planModels = (values.api?.executionModels ?? []).filter((model) => !reviewed.has(model));
  required(
    await run([
      ...helmContainer(k3dTarget(), { chart: join(serverDirectory(), 'chart') }),
      'upgrade',
      serverRelease,
      '/chart',
      '--namespace',
      serverNamespace,
      '--reuse-values',
      '--set',
      `modelGateway.podAnnotations.malm\\.io/model-config-revision=${revision}`,
      '--set-json',
      `api.executionModels=${JSON.stringify([...new Set([...served, ...planModels])])}`,
      '--set-json',
      `api.reviewModels=${JSON.stringify(served)}`,
      '--wait',
      '--wait-for-jobs',
      '--timeout',
      '10m',
    ]),
    'INSTALL_FAILED',
    'The model gateway could not be reloaded.',
    reloadFailedHint,
  );
  return 'reloaded' as const;
};

/** Save the Secret (stdin only, signing key kept) when it changed, then reload. */
const applyConfig = async (run: Run, stored: ModelGatewayConfig, effective: ModelGatewayConfig) => {
  if (modelConfigRevision(stored) !== modelConfigRevision(effective)) {
    await replaceModelConfigSecret(run, k3dTarget(), effective);
  }
  return reloadGateway(run, effective);
};

export const listAiProviders = async (selection: AiProviderSelection) => {
  const record = await requireLocalServer(selection);
  const stored =
    record.model_config_secret_created === true
      ? await readModelConfigSecret(selection.run, k3dTarget())
      : undefined;
  return {
    providers: aiProviders.map((provider) => {
      const route = stored?.providers.find((candidate) => candidate.provider === provider);
      return {
        provider,
        state: route ? ('configured' as const) : ('not_configured' as const),
        models: route?.allowedModels ?? [],
      };
    }),
  };
};

/** Add or replace one provider's key. A same-key rerun changes nothing but finishes a failed reload. */
export const addAiProvider = (
  provider: AiProvider,
  selection: AiProviderSelection,
  source: { fromEnv: string | true | undefined; interactive: boolean },
) =>
  withServerMutationLock(async () => {
    const { run } = selection;
    const change = await prepareChange(selection);
    const key = await readProviderKey(provider, source);
    const controller = await ensureController(selection, change);
    const stored = await readModelConfigSecret(run, k3dTarget());
    const effective = mergeModelConfig(stored, buildModelGatewayConfig({ [provider]: key }));
    const gateway = await applyConfig(run, stored, effective);
    return {
      provider,
      action: stored.providers.some((route) => route.provider === provider)
        ? ('replaced' as const)
        : ('added' as const),
      models: effective.providers.find((route) => route.provider === provider)?.allowedModels ?? [],
      gateway,
      controller,
    };
  });

const confirmRemoval = async (
  provider: AiProvider,
  confirmation: { yes: boolean; interactive: boolean },
) => {
  if (confirmation.yes) {
    return;
  }
  if (!confirmation.interactive) {
    throw serverError(
      'AI_PROVIDER_CONFIRMATION_REQUIRED',
      `Removing the ${providerLabels[provider]} key needs confirmation.`,
      `Run malm ai-providers remove ${provider} --yes.`,
    );
  }
  const approved = await confirm({
    message: `Remove the ${providerLabels[provider]} API key from the local server?`,
  });
  if (approved !== true) {
    throw serverError(
      'AI_PROVIDER_CANCELLED',
      'Removal was cancelled, so nothing was changed.',
      `Run malm ai-providers remove ${provider} again and confirm, or pass --yes.`,
    );
  }
};

export const removeAiProvider = (
  provider: AiProvider,
  selection: AiProviderSelection,
  confirmation: { yes: boolean; interactive: boolean },
) =>
  withServerMutationLock(async () => {
    const { run } = selection;
    // A server with no gateway Secret has no key to remove.
    if ((await prepareChange(selection)).model_config_secret_created !== true) {
      return { provider, removed: false, gateway: 'unchanged' as const };
    }
    const stored = await readModelConfigSecret(run, k3dTarget());
    if (stored.providers.some((route) => route.provider === provider)) {
      await confirmRemoval(provider, confirmation);
    }
    const effective = {
      ...stored,
      providers: stored.providers.filter((route) => route.provider !== provider),
    };
    const gateway = await applyConfig(run, stored, effective);
    return {
      provider,
      removed: effective.providers.length !== stored.providers.length,
      gateway,
    };
  });
