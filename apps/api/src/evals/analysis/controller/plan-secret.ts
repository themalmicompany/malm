import { readFile } from 'node:fs/promises';
import { ApiError } from '@malm/contracts';
import { dirname, join } from 'node:path';
import {
  computeNamespace,
  type ExecutionControllerConfig,
} from '../../executions/controller/config.schema.ts';
import {
  controllerInClusterTokenPath,
  controllerKubectl,
} from '../../executions/controller/control.ts';

/** The server-side token `malm ai-providers add claude-plan` keeps in the release namespace. */
const serverPlanSecret = { name: 'malm-claude-plan', key: 'oauth-token' } as const;
const managedBy = 'malm-controller';

export const analysisPlanSecretName = (analysisId: string) => `malm-analysis-plan-${analysisId}`;

type PlanAnalysis = { config: ExecutionControllerConfig; analysisId: string; orgId: string };

// kubectl errors carry its stdout and stderr, so only this fixed text leaves the module.
const planSecretError = (action: string) =>
  new ApiError(
    409,
    'TRIAL_PLAN_SECRET_READ_FAILED',
    `The analysis copy of the Claude plan token could not be ${action}. Check that the plan is added with malm ai-providers add claude-plan, then retry the analysis.`,
  );

let swept: Promise<void> | undefined;

/**
 * Once per controller process, before its first copy: remove the copies a previous controller
 * left behind when it stopped between creating and deleting one. One replica runs at a time.
 */
const sweepLeftovers = (config: ExecutionControllerConfig) =>
  (swept ??= controllerKubectl(config, [
    '-n',
    computeNamespace(config),
    'delete',
    'secret',
    '--ignore-not-found',
    '-l',
    `app.kubernetes.io/managed-by=${managedBy},malm.dev/analysis-id`,
  ]).then(
    () => undefined,
    () => {
      swept = undefined;
      throw planSecretError('swept');
    },
  ));

/**
 * Copy the current server plan token into this analysis's own Secret in the trial namespace, so a
 * rotated token is what the next analysis uses. The token travels only through kubectl stdout and
 * stdin, never argv, environment or disk.
 */
export const copyAnalysisPlanSecret = async ({ config, analysisId, orgId }: PlanAnalysis) => {
  if (config.LOCAL_PLAN_SECRETS !== '1') {
    throw new ApiError(
      409,
      'TRIAL_PLAN_UNSUPPORTED',
      'This controller does not allow Claude plan Secrets; start the local server with malm server up or connect an API key.',
    );
  }
  await sweepLeftovers(config);
  const namespace = await readFile(
    join(dirname(controllerInClusterTokenPath), 'namespace'),
    'utf8',
  ).catch(() => {
    throw planSecretError('read: the controller does not run in the cluster');
  });
  const token = await controllerKubectl(config, [
    '-n',
    namespace.trim(),
    'get',
    'secret',
    serverPlanSecret.name,
    '-o',
    `jsonpath={.data.${serverPlanSecret.key}}`,
  ]).then(
    ({ stdout }) => stdout.trim(),
    () => '',
  );
  if (!/^[A-Za-z0-9+/]+=*$/u.test(token)) {
    throw planSecretError('read');
  }
  // A retry of this analysis replaces the copy its earlier attempt left.
  await removeAnalysisPlanSecret({ config, analysisId });
  const manifest = JSON.stringify({
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: analysisPlanSecretName(analysisId),
      namespace: computeNamespace(config),
      labels: {
        'app.kubernetes.io/managed-by': managedBy,
        'malm.dev/analysis-id': analysisId,
        'malm.dev/org-id': orgId,
      },
    },
    type: 'Opaque',
    data: { [serverPlanSecret.key]: token },
  });
  // `create`, never `apply`, which would copy the token into an annotation.
  const created = controllerKubectl(config, ['-n', computeNamespace(config), 'create', '-f', '-']);
  created.child.stdin?.end(manifest);
  await created.catch(() => {
    throw planSecretError('created');
  });
};

/** Delete this analysis's plan Secret; a no-op when it was never created. */
export const removeAnalysisPlanSecret = async ({
  config,
  analysisId,
}: Pick<PlanAnalysis, 'config' | 'analysisId'>) => {
  await controllerKubectl(config, [
    '-n',
    computeNamespace(config),
    'delete',
    'secret',
    analysisPlanSecretName(analysisId),
    '--ignore-not-found',
  ]).catch(() => {
    throw planSecretError('removed');
  });
};
