import { codexVersion } from '@malm/eval-contracts';
import { k3dTarget } from '../server/lifecycle/names.ts';
import { withServerMutationLock } from '../server/state.ts';
import { readModelConfigSecret } from '../server/lifecycle/secrets/model-config.ts';
import { fetchChatgptPlanModels, readChatgptLogin } from './chatgpt-login.ts';
import {
  deleteChatgptPlanModels,
  readChatgptPlanModels,
  writeChatgptPlanModels,
} from './chatgpt-plan-models.ts';
import {
  confirmRemoval,
  ensureController,
  prepareChange,
  reloadGateway,
  type AiProviderSelection,
} from './providers.ts';

/** Serve the models this machine's ChatGPT login lists; no credential is saved anywhere. */
export const addChatgptPlan = (selection: AiProviderSelection) =>
  withServerMutationLock(async () => {
    const { run } = selection;
    const change = await prepareChange(selection);
    const models = await fetchChatgptPlanModels(await readChatgptLogin(), codexVersion);
    const controller = await ensureController(selection, change);
    const action = (await readChatgptPlanModels(run)) ? ('replaced' as const) : ('added' as const);
    await writeChatgptPlanModels(run, models);
    const gateway = await reloadGateway(run, await readModelConfigSecret(run, k3dTarget()));
    return { provider: 'chatgpt-plan' as const, action, models, gateway, controller };
  });

export const removeChatgptPlan = (
  selection: AiProviderSelection,
  confirmation: { yes: boolean; interactive: boolean },
) =>
  withServerMutationLock(async () => {
    const { run } = selection;
    const change = await prepareChange(selection);
    await confirmRemoval({ provider: 'chatgpt-plan', label: 'ChatGPT plan' }, confirmation);
    const removed = await deleteChatgptPlanModels(run);
    const gateway =
      change.model_config_secret_created === true
        ? await reloadGateway(run, await readModelConfigSecret(run, k3dTarget()))
        : ('unchanged' as const);
    return { provider: 'chatgpt-plan' as const, removed, gateway };
  });
