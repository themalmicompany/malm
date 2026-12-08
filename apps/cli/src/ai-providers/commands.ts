import type { Command } from 'commander';
import { printResult, type OutputMode } from '../presentation.ts';
import { runProcess } from '../server/process.ts';
import { aiProvider, aiProviders, providerLabels } from './provider-key.ts';
import {
  addAiProvider,
  listAiProviders,
  removeAiProvider,
  type AiProviderSelection,
} from './providers.ts';

const providerArgument = aiProviders.join(', ');
const gatewayLine = { reloaded: 'Reloaded', unchanged: 'Unchanged' };

export const registerAiProviderCommands = (program: Command, mode: () => OutputMode): void => {
  const providers = program
    .command('ai-providers')
    .description(
      'Manage the AI provider API keys of the local server without running malm server up',
    );
  const selection = (): AiProviderSelection => {
    const options = program.opts<{ apiOrigin?: string; allowLoopbackHttp?: boolean }>();
    return {
      apiOrigin: options.apiOrigin,
      allowLoopbackHttp: options.allowLoopbackHttp === true,
      run: runProcess,
    };
  };
  const interactive = () => mode() === 'human' && process.stdin.isTTY;

  providers
    .command('list')
    .description('List each AI provider, whether it has a key and the models it serves')
    .action(async () => {
      const result = await listAiProviders(selection());
      printResult(result, mode(), {
        title: 'AI providers',
        fields: result.providers.map(
          ({ provider, state, models }) =>
            [provider, state === 'configured' ? models.join(', ') : 'not configured'] as const,
        ),
        next: `Add or replace a key with malm ai-providers add <${aiProviders.join('|')}>.`,
      });
    });

  providers
    .command('add')
    .argument('<provider>', providerArgument)
    .description('Add or replace an AI provider API key; the key is never printed')
    .option(
      '--from-env [variable]',
      'Read the key from this environment variable (default: <PROVIDER>_API_KEY) instead of a hidden prompt',
    )
    .action(async (rawProvider: string, raw: { fromEnv?: string | true }) => {
      const result = await addAiProvider(aiProvider(rawProvider), selection(), {
        fromEnv: raw.fromEnv,
        interactive: interactive(),
      });
      printResult(result, mode(), {
        title: `${providerLabels[result.provider]} key ${result.action}`,
        fields: [
          ['Models', result.models.join(', ')],
          ['Gateway', gatewayLine[result.gateway]],
        ],
      });
    });

  providers
    .command('remove')
    .argument('<provider>', providerArgument)
    .description('Remove an AI provider API key from the local server')
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (rawProvider: string, raw: { yes?: boolean }) => {
      const result = await removeAiProvider(aiProvider(rawProvider), selection(), {
        yes: raw.yes === true,
        interactive: interactive(),
      });
      printResult(result, mode(), {
        title: `${providerLabels[result.provider]} ${result.removed ? 'key removed' : 'had no key'}`,
        fields: [['Gateway', gatewayLine[result.gateway]]],
      });
    });
};
