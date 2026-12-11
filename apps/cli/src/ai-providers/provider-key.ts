import { isCancel, password } from '@clack/prompts';
import { CliError } from '../errors.ts';
import { serverError } from '../server/failures.ts';

export const aiProviders = ['anthropic', 'openai', 'deepseek'] as const;
export type AiProvider = (typeof aiProviders)[number];

const keyVariables: Record<AiProvider, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
};

export const aiProvider = (value: string): AiProvider => {
  const provider = aiProviders.find((name) => name === value);
  if (provider === undefined) {
    throw new CliError({
      code: 'INVALID_ARGUMENTS',
      // The value is never echoed: it may be a key passed in place of the name.
      message: `The AI provider must be one of: ${[...aiProviders, 'claude-plan', 'chatgpt-plan'].join(', ')}.`,
      hint: 'Pass the provider name, such as malm ai-providers add anthropic, not the key.',
      exitCode: 2,
    });
  }
  return provider;
};

export const providerLabels: Record<AiProvider, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
};

export const invalidArguments = (message: string, hint: string) =>
  new CliError({ code: 'INVALID_ARGUMENTS', message, hint, exitCode: 2 });

/** What a credential is called and where it is read from by default. */
export type CredentialSource = { label: string; variable: string; command: string };

/** Errors name the variable, never its value. */
export const readCredentialFromEnv = (credential: CredentialSource, fromEnv: string | true) => {
  const name = fromEnv === true ? credential.variable : fromEnv;
  // A key pasted in place of a name must not be echoed back in the error.
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
    throw invalidArguments(
      'The --from-env value is not an environment variable name.',
      `Pass the variable name, such as --from-env ${credential.variable}, not the value.`,
    );
  }
  const value = process.env[name]?.trim();
  if (!value) {
    // Only the default name is shown: a passed name may itself be a key.
    const variable = fromEnv === true ? `The ${name}` : 'The --from-env';
    throw invalidArguments(
      `${variable} environment variable is unset or empty.`,
      `Export the ${credential.label} as ${credential.variable}, then run ${credential.command} --from-env.`,
    );
  }
  return value;
};

/** The key from a named variable or a hidden prompt; there is no flag that takes the value. */
export const readProviderKey = async (
  provider: AiProvider,
  source: { fromEnv: string | true | undefined; interactive: boolean },
): Promise<string> => {
  if (source.fromEnv !== undefined) {
    return readCredentialFromEnv(
      {
        label: `${providerLabels[provider]} API key`,
        variable: keyVariables[provider],
        command: `malm ai-providers add ${provider}`,
      },
      source.fromEnv,
    );
  }
  if (!source.interactive) {
    throw invalidArguments(
      `No ${providerLabels[provider]} API key was given, and this is not an interactive terminal.`,
      `Export the key as ${keyVariables[provider]} and run malm ai-providers add ${provider} --from-env.`,
    );
  }
  const answer = await password({ message: `${providerLabels[provider]} API key (hidden)` });
  if (isCancel(answer) || answer.trim() === '') {
    throw serverError(
      'AI_PROVIDER_CANCELLED',
      'No API key was entered, so nothing was changed.',
      `Run malm ai-providers add ${provider} again and enter the key.`,
    );
  }
  return answer.trim();
};
