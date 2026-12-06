import { modelOperationPath } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { modelConfigSchema } from '@malm/eval-contracts';

/** Credentials may reach only operator-pinned vendor origins, or an explicit loopback test receiver. */
export const validateModelDestinations = (config: z.infer<typeof modelConfigSchema>) => {
  const origins = {
    anthropic: 'https://api.anthropic.com',
    openai: 'https://api.openai.com',
    deepseek: 'https://api.deepseek.com',
  };
  for (const route of config.providers) {
    const url = new URL(route.providerUrl);
    const local =
      url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const paths =
      route.provider === 'deepseek' && route.operation === 'chat-completions'
        ? ['/chat/completions', '/v1/chat/completions']
        : [modelOperationPath(route.operation)];
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !paths.includes(url.pathname) ||
      (!local && url.origin !== origins[route.provider]) ||
      (route.provider === 'anthropic' && route.operation !== 'messages') ||
      (route.provider === 'openai' && route.operation === 'messages') ||
      (route.provider === 'deepseek' && route.operation !== 'chat-completions')
    ) {
      throw new Error('Invalid operator model destination.');
    }
  }
};
