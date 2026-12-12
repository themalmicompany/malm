import { parseJson } from '@malm/contracts';
import { required, serverError } from '../server/failures.ts';
import {
  k3dTarget,
  ownershipLabel,
  ownershipValue,
  serverNamespace,
} from '../server/lifecycle/names.ts';
import { kubectlContainer } from '../server/lifecycle/tools.ts';
import type { runProcess } from '../server/process.ts';
import { savedPlanModelsSchema } from './chatgpt-login.schema.ts';
import { claudePlanModels, claudePlanSecretExists } from './plan-secret.ts';

type Run = typeof runProcess;

/**
 * The ChatGPT plan's marker and the models its account lists. It holds no
 * credential: each execution carries a fresh access token, and the refresh
 * token never leaves this machine's Codex login.
 */
export const chatgptPlanConfigMap = { name: 'malm-chatgpt-plan', key: 'models' } as const;

const queryHint = 'Check the cluster connection, then run the same command again.';

/** The plan's models, or undefined when the ChatGPT plan is not added. */
export const readChatgptPlanModels = async (run: Run): Promise<string[] | undefined> => {
  const stdout = required(
    await run([
      ...kubectlContainer(serverNamespace, { target: k3dTarget() }),
      'get',
      'configmap',
      chatgptPlanConfigMap.name,
      '--ignore-not-found',
      '--output',
      `jsonpath={.data.${chatgptPlanConfigMap.key}}`,
    ]),
    'AI_PROVIDER_SECRET_FAILED',
    'kubectl could not read the ChatGPT plan models.',
    queryHint,
  ).stdout.trim();
  if (stdout === '') {
    return undefined;
  }
  const parsed = savedPlanModelsSchema.safeParse(
    (() => {
      try {
        return parseJson(stdout);
      } catch {
        return null;
      }
    })(),
  );
  if (!parsed.success) {
    throw serverError(
      'AI_PROVIDER_SECRET_FAILED',
      'The saved ChatGPT plan models are in a format this CLI cannot read.',
      'Run malm ai-providers add chatgpt-plan again to replace them.',
    );
  }
  return parsed.data;
};

/** Every added plan's models: the gateway serves them, and no plan model is ever reviewed. */
export const servedPlanModels = async (run: Run): Promise<string[]> => [
  ...((await claudePlanSecretExists(run)) ? claudePlanModels : []),
  ...((await readChatgptPlanModels(run)) ?? []),
];

export const writeChatgptPlanModels = async (run: Run, models: string[]) => {
  const manifest = `${JSON.stringify({
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name: chatgptPlanConfigMap.name,
      namespace: serverNamespace,
      labels: { [ownershipLabel]: ownershipValue },
    },
    data: { [chatgptPlanConfigMap.key]: JSON.stringify(models) },
  })}\n`;
  const kubectl = kubectlContainer(serverNamespace, { stdin: true, target: k3dTarget() });
  required(
    await run([...kubectl, 'apply', '--filename', '-'], { input: manifest }),
    'AI_PROVIDER_SECRET_FAILED',
    'The ChatGPT plan models could not be saved on the local server.',
    'Check that the context may create and update ConfigMaps in the malm namespace, then run the same command again.',
  );
};

export const deleteChatgptPlanModels = async (run: Run): Promise<boolean> =>
  required(
    await run([
      ...kubectlContainer(serverNamespace, { target: k3dTarget() }),
      'delete',
      'configmap',
      chatgptPlanConfigMap.name,
      '--ignore-not-found',
      '--output',
      'name',
    ]),
    'AI_PROVIDER_SECRET_FAILED',
    'kubectl could not delete the ChatGPT plan models.',
    queryHint,
  ).stdout.trim() !== '';
