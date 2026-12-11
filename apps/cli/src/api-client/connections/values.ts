import { password } from '@clack/prompts';
import { connectionValuesSchema, connectionValueSchema, parseJson } from '@malm/contracts';
import { CliError } from '../../errors.ts';

/** Where credential values come from: an approved pipe, hidden prompts or one named variable. */
type ConnectionValueInput = {
  stdin: boolean;
  human: boolean;
  raw: boolean;
  valueEnv?: string | undefined;
};

const readEnvironmentValue = (fields: string[], valueEnv: string) => {
  if (fields.length !== 1) {
    throw new CliError({
      code: 'CONNECTION_INPUT_INVALID',
      message: '--value-env requires exactly one credential field.',
      hint: 'Use --values-stdin with a JSON object for multiple fields.',
    });
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(valueEnv)) {
    throw new CliError({
      code: 'CONNECTION_INPUT_INVALID',
      message: '--value-env must name an environment variable.',
      hint: 'Pass the variable name, never the value, for example --value-env EXAMPLE_TOKEN.',
    });
  }
  const source = process.env[valueEnv];
  if (source === undefined) {
    throw new CliError({
      code: 'CONNECTION_INPUT_REQUIRED',
      message: `The environment variable ${valueEnv} is not set.`,
      hint: 'Export it in the current shell or supply the value through an approved stdin pipe.',
    });
  }
  const field = fields[0] ?? '';
  const parsed = connectionValuesSchema.safeParse({ [field]: source });
  if (!parsed.success) {
    throw new CliError({
      code: 'CONNECTION_INPUT_INVALID',
      message: 'The environment value is empty or invalid.',
      hint: 'Supply one non-empty value within the connection payload limit.',
    });
  }
  return parsed.data;
};

const readStdinText = async () => {
  if (process.stdin.isTTY) {
    throw new CliError({
      code: 'CONNECTION_STDIN_REQUIRED',
      message: 'Use an approved secret-supplier pipe or the hidden interactive prompt.',
      hint: 'Pipe credentials from an approved secret supplier, or omit the stdin flag to use hidden terminal entry.',
    });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if (!(chunk instanceof Uint8Array)) {
      throw new CliError({
        code: 'CONNECTION_INPUT_INVALID',
        message: 'Credential input must be bytes.',
        hint: 'Check connections --help and supply credentials through hidden prompts or an approved stdin pipe.',
      });
    }
    size += chunk.byteLength;
    if (size > 65536) {
      throw new CliError({
        code: 'CONNECTION_INPUT_TOO_LARGE',
        message: 'Credential input exceeds 64 KiB.',
        hint: 'Reduce the credential input to at most 64 KiB; split independent connections if necessary.',
      });
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
};

const parseStdinValue = (fields: string[], text: string, raw: boolean): unknown => {
  try {
    return raw && fields.length === 1
      ? { [fields[0] ?? '']: text.replace(/\r?\n$/u, '') }
      : parseJson(text);
  } catch {
    throw new CliError({
      code: 'CONNECTION_INPUT_INVALID',
      message:
        'Pipe a JSON object containing the declared credential fields; no values were saved.',
      hint: 'For one raw value, use --secret-stdin instead. Never pass secrets in flags or agent messages.',
    });
  }
};

const readHiddenValues = async (fields: string[]) => {
  const values: Record<string, string> = {};
  for (const field of fields) {
    const answer = await password({ message: `${field} (hidden)` });
    const parsed = connectionValueSchema.safeParse(answer);
    if (!parsed.success) {
      throw new CliError({
        code: 'CONNECTION_INPUT_REQUIRED',
        message: 'Credential entry was cancelled or empty; no values were saved.',
        hint: 'Retry with the declared fields through hidden prompts or an approved secret supplier.',
      });
    }
    values[field] = parsed.data;
  }
  return values;
};

const declaredValues = (fields: string[], value: unknown) => {
  const parsed = connectionValuesSchema.safeParse(value);
  if (
    !parsed.success ||
    JSON.stringify(Object.keys(parsed.data).sort()) !== JSON.stringify([...fields].sort())
  ) {
    throw new CliError({
      code: 'CONNECTION_INPUT_REQUIRED',
      message: 'Supply exactly the declared credential fields.',
      hint: 'Use hidden prompts, --values-stdin for JSON, or --secret-stdin for one raw value.',
      details: { fields: fields.map((name) => ({ path: [name], code: 'required' })) },
    });
  }
  return parsed.data;
};

export const readConnectionValues = async (
  fields: string[],
  input: ConnectionValueInput,
): Promise<Record<string, string>> => {
  if (!fields.length) {
    return {};
  }
  if (input.valueEnv !== undefined) {
    return readEnvironmentValue(fields, input.valueEnv);
  }
  if (input.raw && fields.length !== 1) {
    throw new CliError({
      code: 'CONNECTION_INPUT_INVALID',
      message: '--secret-stdin requires exactly one credential field.',
      hint: 'Use --values-stdin with a JSON object for multiple fields.',
    });
  }
  let value: unknown;
  if (input.stdin) {
    value = parseStdinValue(fields, await readStdinText(), input.raw);
  } else if (input.human && process.stdin.isTTY) {
    value = await readHiddenValues(fields);
  }
  return declaredValues(fields, value);
};
