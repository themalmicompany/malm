import { password } from '@clack/prompts';
import { secretValueSchema } from '@malm/contracts';
import { CliError } from '../../errors.ts';

/** Where the secret value comes from: an approved pipe, a hidden prompt or one named variable. */
type SecretValueInput = {
  stdin: boolean;
  human: boolean;
  fromEnv?: string | undefined;
};

const valueHint =
  'Supply one non-empty value of at most 16 KiB with --from-env <VAR>, --secret-stdin or the hidden prompt.';

const readEnvironmentValue = (fromEnv: string) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(fromEnv)) {
    throw new CliError({
      code: 'SECRET_INPUT_INVALID',
      message: '--from-env must name an environment variable.',
      hint: 'Pass the variable name, never the value, for example --from-env EXAMPLE_TOKEN.',
    });
  }
  const source = process.env[fromEnv];
  if (source === undefined) {
    throw new CliError({
      code: 'SECRET_INPUT_REQUIRED',
      message: `The environment variable ${fromEnv} is not set.`,
      hint: 'Export it in the current shell or supply the value through an approved stdin pipe.',
    });
  }
  return source;
};

const readStdinText = async () => {
  if (process.stdin.isTTY) {
    throw new CliError({
      code: 'SECRET_STDIN_REQUIRED',
      message: 'Use an approved secret-supplier pipe or the hidden interactive prompt.',
      hint: 'Pipe credentials from an approved secret supplier, or omit the stdin flag to use hidden terminal entry.',
    });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if (!(chunk instanceof Uint8Array)) {
      throw new CliError({
        code: 'SECRET_INPUT_INVALID',
        message: 'Credential input must be bytes.',
        hint: 'Check secrets --help and supply credentials through hidden prompts or an approved stdin pipe.',
      });
    }
    size += chunk.byteLength;
    if (size > 65536) {
      throw new CliError({
        code: 'SECRET_INPUT_TOO_LARGE',
        message: 'Credential input exceeds 64 KiB.',
        hint: 'A secret holds one value of at most 16 KiB; supply only that value.',
      });
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
};

const readHiddenValue = async () => {
  const answer = await password({ message: 'Secret value (hidden)' });
  return typeof answer === 'string' ? answer : undefined;
};

/** A value-less secret refuses a supplied value instead of dropping it. */
const refuseValueInput = (input: SecretValueInput) => {
  if (input.fromEnv !== undefined || input.stdin) {
    throw new CliError({
      code: 'SECRET_INPUT_INVALID',
      message: 'This OAuth secret takes no value; nothing was saved.',
      hint: 'Run the command again without --from-env or --secret-stdin.',
    });
  }
};

const checkedValue = (value: string | undefined) => {
  if (!value) {
    throw new CliError({
      code: 'SECRET_INPUT_REQUIRED',
      message: 'The secret value is missing or empty; no value was saved.',
      hint: valueHint,
    });
  }
  const parsed = secretValueSchema.safeParse(value);
  if (!parsed.success) {
    throw new CliError({
      code: 'SECRET_INPUT_INVALID',
      message: 'The secret value is longer than 16 KiB or contains a NUL byte; no value was saved.',
      hint: valueHint,
    });
  }
  return parsed.data;
};

/** The secret's one value, or none when `required` is false (an OAuth secret without client secret). */
export const readSecretValue = async (
  required: boolean,
  input: SecretValueInput,
): Promise<string | undefined> => {
  if (!required) {
    refuseValueInput(input);
    return undefined;
  }
  if (input.fromEnv !== undefined) {
    return checkedValue(readEnvironmentValue(input.fromEnv));
  }
  if (input.stdin) {
    return checkedValue((await readStdinText()).replace(/\r?\n$/u, ''));
  }
  return checkedValue(input.human && process.stdin.isTTY ? await readHiddenValue() : undefined);
};
