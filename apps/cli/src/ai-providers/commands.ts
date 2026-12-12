import type { Command } from 'commander';
import { printResult, type OutputMode } from '../presentation.ts';
import { serverProgress } from '../server/commands.ts';
import { phaseLines } from '../server/phase-progress.ts';
import { runProcess } from '../server/process.ts';
import { addClaudePlan, removeClaudePlan } from './claude-plan.ts';
import { aiProvider, aiProviders, invalidArguments, providerLabels } from './provider-key.ts';
import { reviewsLine } from './review-line.ts';
import {
  addAiProvider,
  listAiProviders,
  removeAiProvider,
  type AiProviderSelection,
} from './providers.ts';

const providerArgument = [...aiProviders, 'claude-plan'].join(', ');
const gatewayLine = { reloaded: 'Reloaded', unchanged: 'Unchanged' };
const controllerLine = { installed: 'Installed', present: 'Already installed' };

type AiProviderCommandContext = {
  providers: Command;
  selection: () => AiProviderSelection;
  interactive: () => boolean;
  mode: () => OutputMode;
};

const registerList = ({ providers, selection, mode }: AiProviderCommandContext) => {
  providers
    .command('list')
    .description('List each AI provider, whether it is configured and the models it serves')
    .action(async () => {
      const result = await listAiProviders(selection());
      printResult(result, mode(), {
        title: 'AI providers',
        fields: [
          ...result.providers.map(
            ({ provider, state, models }) =>
              [provider, state === 'configured' ? models.join(', ') : 'not configured'] as const,
          ),
          ['Reviews', reviewsLine(result)],
        ],
        next: `Add or replace a key or the Claude plan with malm ai-providers add <${[...aiProviders, 'claude-plan'].join('|')}>.`,
      });
    });
};

const registerAdd = ({ providers, selection, interactive, mode }: AiProviderCommandContext) => {
  providers
    .command('add')
    .argument('<provider>', providerArgument)
    .description(
      'Add or replace an AI provider API key or the Claude plan token; the value is never printed',
    )
    .option(
      '--from-env [variable]',
      'Read the key from this environment variable (default: <PROVIDER>_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN for claude-plan) instead of a hidden prompt',
    )
    .option(
      '--model <id>',
      'Also serve this priced model (API key providers only); repeat for more',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .action(async (rawProvider: string, raw: { fromEnv?: string | true; model: string[] }) => {
      const source = { fromEnv: raw.fromEnv, interactive: interactive() };
      if (rawProvider === 'claude-plan' && raw.model.length > 0) {
        throw invalidArguments(
          'The Claude plan serves its own models, so --model applies only to API key providers.',
          'Run malm ai-providers add claude-plan without --model.',
        );
      }
      const result =
        rawProvider === 'claude-plan'
          ? await addClaudePlan(selection(), source)
          : await addAiProvider(aiProvider(rawProvider), selection(), {
              ...source,
              models: raw.model,
            });
      printResult(result, mode(), {
        title:
          result.action === 'updated'
            ? `${providerLabels[result.provider]} models updated`
            : `${result.provider === 'claude-plan' ? 'Claude plan' : `${providerLabels[result.provider]} key`} ${result.action}`,
        next: 'Run malm ai-providers list to check every provider, then malm eval list and malm eval execute --evaluation <id> to use them.',
        fields: [
          ['Models', result.models.join(', ')],
          ['Gateway', gatewayLine[result.gateway]],
          ['Trial controller', controllerLine[result.controller]],
        ],
      });
    });
};

const registerRemove = ({ providers, selection, interactive, mode }: AiProviderCommandContext) => {
  providers
    .command('remove')
    .argument('<provider>', providerArgument)
    .description(
      'Remove an AI provider API key, or the Claude plan token from the server and this machine',
    )
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (rawProvider: string, raw: { yes?: boolean }) => {
      const confirmation = { yes: raw.yes === true, interactive: interactive() };
      const result =
        rawProvider === 'claude-plan'
          ? await removeClaudePlan(selection(), confirmation)
          : await removeAiProvider(aiProvider(rawProvider), selection(), confirmation);
      printResult(result, mode(), {
        title:
          result.provider === 'claude-plan'
            ? `Claude plan ${result.removed ? 'removed' : 'was not added'}`
            : `${providerLabels[result.provider]} ${result.removed ? 'key removed' : 'had no key'}`,
        fields: [['Gateway', gatewayLine[result.gateway]]],
        next: 'Run malm ai-providers list to check which providers remain.',
      });
    });
};

export const registerAiProviderCommands = (
  program: Command,
  mode: () => OutputMode,
  packageRoot: string,
): void => {
  const providers = program
    .command('ai-providers')
    .description(
      'Manage the AI provider API keys and Claude plan of the local server without running malm server up',
    );
  const selection = (): AiProviderSelection => {
    const options = program.opts<{ apiOrigin?: string; allowLoopbackHttp?: boolean }>();
    return {
      apiOrigin: options.apiOrigin,
      allowLoopbackHttp: options.allowLoopbackHttp === true,
      run: runProcess,
      packageRoot,
      // The first add installs the trial controller, which takes minutes.
      progress: (phase) => {
        serverProgress(mode(), phaseLines[phase]);
      },
      log: (message) => {
        serverProgress(mode(), message);
      },
    };
  };
  const context = {
    providers,
    selection,
    interactive: () => mode() === 'human' && process.stdin.isTTY,
    mode,
  };
  registerList(context);
  registerAdd(context);
  registerRemove(context);
};
