import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiErrorCodes, apiRecoveryHint } from '@malm/contracts';
import type { JsonObject, JsonValue } from '@malm/contracts';
import { cliErrorCodes } from '../src/errors.ts';
import { evaluationAuthoringJsonSchema, evaluationSchemaUrl } from '@malm/eval-contracts';
import type { Argument, Command, Option } from 'commander';
import { format, resolveConfig } from 'prettier';
import { createCli } from '../src/cli.ts';
import { renderEvalSetupSchema } from './eval-setup-schema.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

type FieldRow = {
  readonly path: string;
  readonly type: string;
  readonly required: boolean;
  readonly description: string;
  readonly rules: readonly string[];
};

const byName = (left: { name(): string }, right: { name(): string }): number => {
  const leftName = left.name();
  const rightName = right.name();
  return leftName < rightName ? -1 : leftName > rightName ? 1 : 0;
};

const normalize = (value: string): string => value.replaceAll(/\s+/gu, ' ').trim();

/** Escape prose for MDX and Markdown table cells. */
const mdxText = (value: string): string =>
  normalize(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('{', '&#123;')
    .replaceAll('}', '&#125;')
    .replaceAll('|', '\\|');

const code = (value: string): string =>
  `\`${value.replaceAll('`', '\\`').replaceAll('|', '\\|')}\``;

const descriptionParagraphs = (value: string): string[] =>
  value
    .split('\n')
    .map((line) => normalize(line))
    .filter(Boolean)
    .map(mdxText);

const table = (header: readonly string[], rows: readonly (readonly string[])[]): string[] => [
  `| ${header.join(' | ')} |`,
  `| ${header.map(() => '---').join(' | ')} |`,
  ...rows.map((row) => `| ${row.join(' | ')} |`),
];

/** Commander's own visibility rules, without the implicit `help` placeholder command. */
const visibleChildren = (command: Command): Command[] =>
  command
    .createHelp()
    .visibleCommands(command)
    .filter((child) => command.commands.includes(child))
    .sort(byName);

const visibleOptions = (command: Command): Option[] =>
  command.options.filter((option) => !option.hidden);

const optionRows = (options: readonly Option[]): string[][] =>
  options.map((option) => [
    code(option.flags),
    option.mandatory ? 'Yes' : 'No',
    mdxText(option.description),
    defaultLabel(option),
  ]);

const argumentLabel = (argument: Argument): string => {
  const name = `${argument.name()}${argument.variadic ? '...' : ''}`;
  return code(argument.required ? `<${name}>` : `[${name}]`);
};

const defaultLabel = (option: Option): string =>
  option.defaultValue === undefined ? '' : code(JSON.stringify(option.defaultValue));

const renderArguments = (command: Command, lines: string[]): void => {
  const argumentsToRender = command.registeredArguments;
  if (argumentsToRender.length === 0) {
    return;
  }
  lines.push(
    'Arguments:',
    '',
    ...table(
      ['Argument', 'Required', 'Description'],
      argumentsToRender.map((argument) => [
        argumentLabel(argument),
        argument.required ? 'Yes' : 'No',
        mdxText(argument.description),
      ]),
    ),
    '',
  );
};

const renderOptions = (command: Command, lines: string[]): void => {
  const options = visibleOptions(command);
  if (options.length === 0) {
    return;
  }
  lines.push(
    'Options:',
    '',
    ...table(['Option', 'Required', 'Description', 'Default'], optionRows(options)),
    '',
  );
};

const renderCommand = (command: Command, parents: readonly string[], lines: string[]): void => {
  const path = [...parents, command.name()];
  const description = command.description();
  lines.push(`${'#'.repeat(path.length + 1)} ${code(`malm ${path.join(' ')}`)}`, '');
  for (const paragraph of descriptionParagraphs(description)) {
    lines.push(paragraph, '');
  }
  const children = visibleChildren(command);
  if (children.length > 0) {
    lines.push(
      `Subcommands: ${children.map((child) => code(`malm ${[...path, child.name()].join(' ')}`)).join(', ')}.`,
      '',
    );
  }
  renderArguments(command, lines);
  renderOptions(command, lines);
  if (
    children.length === 0 &&
    command.registeredArguments.length === 0 &&
    visibleOptions(command).length === 0
  ) {
    lines.push('No arguments or options.', '');
  }
  for (const child of children) {
    renderCommand(child, path, lines);
  }
};

const formatMdx = async (filePath: string, source: string): Promise<string> => {
  const config = (await resolveConfig(filePath)) ?? {};
  return format(source, { ...config, parser: 'mdx', filepath: filePath });
};

const renderCliReference = async (filePath: string): Promise<string> => {
  Object.defineProperty(globalThis, 'MALM_CLI_VERSION', {
    configurable: true,
    value: '0.0.0',
  });
  const program = createCli('docs-reference');
  const lines: string[] = [
    '---',
    "title: 'CLI reference'",
    "description: 'Every malm command, argument and option, generated from the CLI program.'",
    '---',
    '',
    '> Generated by `pnpm docs:reference`; do not edit.',
    '',
  ];
  for (const paragraph of descriptionParagraphs(program.description())) {
    lines.push(paragraph, '');
  }
  lines.push(
    'Add `--help` to any command, or run `malm help [command]`, for the same text in the terminal.',
    '',
    '## Global options',
    '',
    'These options apply to every command.',
    '',
    ...table(['Option', 'Required', 'Description', 'Default'], optionRows(visibleOptions(program))),
    '',
  );
  for (const command of visibleChildren(program)) {
    renderCommand(command, [], lines);
  }
  return formatMdx(filePath, lines.join('\n'));
};

const schemaRoot: JsonValue = evaluationAuthoringJsonSchema();

const asObject = (value: JsonValue | undefined): JsonObject | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;

const property = (value: JsonValue | undefined, key: string): JsonValue | undefined =>
  asObject(value)?.[key];

const stringProperty = (value: JsonValue | undefined, key: string): string | undefined => {
  const entry = property(value, key);
  return typeof entry === 'string' ? entry : undefined;
};

const arrayProperty = (
  value: JsonValue | undefined,
  key: string,
): readonly JsonValue[] | undefined => {
  const entry = property(value, key);
  return Array.isArray(entry) ? entry : undefined;
};

const stringArray = (value: JsonValue | undefined): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

const constantLabel = (value: JsonValue | undefined): string | undefined => {
  if (typeof value === 'string') {
    return value;
  }
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined;
};

const objectEntries = (value: JsonValue | undefined): Array<[string, JsonValue]> =>
  Object.entries(asObject(value) ?? {});

const dereference = (value: JsonValue | undefined, root: JsonValue): JsonValue | undefined => {
  const reference = stringProperty(value, '$ref');
  if (reference?.startsWith('#/$defs/')) {
    const name = reference.slice('#/$defs/'.length);
    return property(property(root, '$defs'), name) ?? value;
  }
  return value;
};

/** A `$defs` entry that refers to itself, such as the free-form JSON value type. */
const isRecursiveDefinition = (value: JsonValue | undefined): boolean => {
  const reference = stringProperty(value, '$ref');
  if (!reference?.startsWith('#/$defs/')) {
    return false;
  }
  return JSON.stringify(dereference(value, schemaRoot) ?? null).includes(`"${reference}"`);
};

const jsonType = (
  value: JsonValue | undefined,
  root: JsonValue,
  seen: ReadonlySet<JsonValue> = new Set(),
): string => {
  if (value === undefined) {
    return 'any';
  }
  if (seen.has(value)) {
    return 'recursive';
  }
  const next = new Set(seen).add(value);
  if (isRecursiveDefinition(value)) {
    return 'json';
  }
  if (stringProperty(value, '$ref')) {
    return jsonType(dereference(value, root), root, next);
  }
  const constant = property(value, 'const');
  if (constant !== undefined) {
    return JSON.stringify(constant);
  }
  const enumValues = arrayProperty(value, 'enum');
  if (enumValues) {
    return enumValues.map((entry) => JSON.stringify(entry)).join(' | ');
  }
  const variants = arrayProperty(value, 'oneOf') ?? arrayProperty(value, 'anyOf');
  if (variants) {
    return [...new Set(variants.map((variant) => jsonType(variant, root, next)))].join(' | ');
  }
  const typeValue = property(value, 'type');
  if (Array.isArray(typeValue)) {
    return typeValue.filter((entry): entry is string => typeof entry === 'string').join(' | ');
  }
  const format = stringProperty(value, 'format');
  if (typeValue === 'string' && format) {
    return `string (${format})`;
  }
  const items = property(value, 'items');
  if (typeValue === 'array' && items !== undefined) {
    const itemType = jsonType(items, root, next);
    return itemType.includes(' ') ? `(${itemType})[]` : `${itemType}[]`;
  }
  return typeof typeValue === 'string' ? typeValue : 'any';
};

/** Defaults and validation rules an author must satisfy, in schema keyword order. */
const schemaRules = (value: JsonValue | undefined): string[] => {
  const rules: string[] = [];
  const defaultValue = property(value, 'default');
  if (defaultValue !== undefined) {
    rules.push(`Default: ${code(JSON.stringify(defaultValue))}.`);
  }
  const pattern = stringProperty(value, 'pattern');
  if (pattern) {
    rules.push(`Pattern: ${code(pattern)}.`);
  }
  const keyPattern = stringProperty(property(value, 'propertyNames'), 'pattern');
  if (keyPattern) {
    rules.push(`Keys match ${code(keyPattern)}.`);
  }
  for (const [keyword, label] of [
    ['minimum', '≥'],
    ['exclusiveMinimum', '>'],
    ['maximum', '≤'],
    ['exclusiveMaximum', '<'],
  ] as const) {
    const bound = property(value, keyword);
    // Zod adds the safe-integer range to every integer; it is not an authoring rule.
    if (typeof bound === 'number' && Math.abs(bound) < Number.MAX_SAFE_INTEGER) {
      rules.push(`Must be ${label} ${String(bound)}.`);
    }
  }
  return rules;
};

const schemaDescription = (value: JsonValue | undefined, root: JsonValue): string =>
  stringProperty(value, 'description') ??
  stringProperty(dereference(value, root), 'description') ??
  '';

const fieldRow = (
  path: string,
  schema: JsonValue | undefined,
  required: boolean,
  root: JsonValue,
): FieldRow => ({
  path,
  type: jsonType(schema, root),
  required,
  description: mdxText(schemaDescription(schema, root)),
  rules: [...schemaRules(schema), ...schemaRules(dereference(schema, root))].filter(
    (rule, index, all) => all.indexOf(rule) === index,
  ),
});

const variantLabel = (variant: JsonValue | undefined, index: number): string => {
  const constants = objectEntries(property(variant, 'properties'))
    .map(([, propertySchema]) => property(propertySchema, 'const'))
    .map(constantLabel)
    .filter((value): value is string => value !== undefined);
  if (constants.length === 1) {
    return constants[0] ?? `variant ${String(index + 1)}`;
  }
  const required = stringArray(property(variant, 'required'));
  if (required.length > 0 && required.length <= 3) {
    return required.join('+');
  }
  return `variant ${String(index + 1)}`;
};

const collectFieldRows = (root: JsonValue): FieldRow[] => {
  const rows: FieldRow[] = [];
  const descend = (
    raw: JsonValue | undefined,
    path: string,
    seen: ReadonlySet<JsonValue>,
  ): void => {
    if (isRecursiveDefinition(raw)) {
      return;
    }
    const schema = dereference(raw, root);
    if (schema === undefined || seen.has(schema)) {
      return;
    }
    const next = new Set(seen).add(schema);
    const variants = arrayProperty(schema, 'oneOf') ?? arrayProperty(schema, 'anyOf');
    if (variants) {
      variants.forEach((variant, index) => {
        descend(variant, `${path}[${variantLabel(dereference(variant, root), index)}]`, next);
      });
      return;
    }
    const items = property(schema, 'items');
    if (property(schema, 'type') === 'array' || items !== undefined) {
      if (items !== undefined) {
        descend(items, `${path}[]`, next);
      }
      return;
    }
    const properties = asObject(property(schema, 'properties'));
    if (properties) {
      const required = new Set(stringArray(property(schema, 'required')));
      for (const [key, propertySchema] of Object.entries(properties)) {
        const childPath = path ? `${path}.${key}` : key;
        rows.push(fieldRow(childPath, propertySchema, required.has(key), root));
        descend(propertySchema, childPath, next);
      }
      return;
    }
    const additional = asObject(property(schema, 'additionalProperties'));
    if (additional) {
      const childPath = `${path}.*`;
      rows.push(fieldRow(childPath, additional, false, root));
      descend(additional, childPath, next);
    }
  };
  descend(root, '', new Set());
  return rows;
};

const renderEvalJsonReference = async (filePath: string): Promise<string> => {
  const rows = collectFieldRows(schemaRoot);
  const lines: string[] = [
    '---',
    "title: 'eval.json reference'",
    "description: 'Every authoring field accepted in an eval.json file.'",
    '---',
    '',
    '> Generated by `pnpm docs:reference`; do not edit.',
    '',
    `The schema's \`$id\` is \`${evaluationSchemaUrl}\`. \`malm eval setup --init\` writes that URL as \`$schema\` for editor discovery. The CLI installs the schema with the \`malm-eval-setup\` skill, and these docs include a copy at [/schemas/eval/v1.json](/schemas/eval/v1.json). For offline editor validation, point \`$schema\` at the installed copy, for example \`"$schema": "./.agents/skills/malm-eval-setup/references/eval-config.schema.json"\` from an \`eval.json\` at the project root.`,
    '',
    'Paths use `.` for object keys, `[]` for array items, `.*` for any key of a map, and `[cli]` or `[field+equals]` for one variant of a choice, named by its type value or its required keys. A `json` type accepts any JSON value.',
    '',
    'The schema accepts `claude`, `codex` and `opencode` agents. The local server runs all three. Its model keys are in [Run the local server](/guides/local-server#model-keys).',
    '',
    '## Fields',
    '',
    ...table(
      ['Path', 'Type', 'Required', 'Description'],
      rows.map((row) => [
        code(row.path),
        code(row.type),
        row.required ? 'Yes' : 'No',
        [row.description, ...row.rules].filter(Boolean).join(' '),
      ]),
    ),
  ];
  return formatMdx(filePath, lines.join('\n'));
};

const renderErrorCodesReference = async (filePath: string): Promise<string> => {
  const lines: string[] = [
    '---',
    "title: 'Error codes'",
    "description: 'Every stable public API and CLI error code, with its meaning and recovery guidance.'",
    '---',
    '',
    '> Generated by `pnpm docs:reference`; do not edit.',
    '',
    'Every error carries a stable `error.code` in `--json` output and in API error bodies, next to a message and a recovery hint for that occurrence. Codes used by both the API and the CLI appear in both tables, with the meaning each side gives them. A newer API can return a code this page does not list yet.',
    '',
    '## API error codes',
    '',
    ...table(
      ['Code', 'Status', 'Meaning', 'Default recovery'],
      Object.entries(apiErrorCodes).map(([errorCode, { status, meaning }]) => {
        const statuses = typeof status === 'number' ? [status] : status;
        const hints = [...new Set(statuses.map((value) => apiRecoveryHint(value, errorCode)))];
        return [code(errorCode), statuses.join(', '), mdxText(meaning), mdxText(hints.join(' '))];
      }),
    ),
    '',
    '## CLI error codes',
    '',
    ...table(
      ['Code', 'Meaning'],
      Object.entries(cliErrorCodes).map(([errorCode, meaning]) => [
        code(errorCode),
        mdxText(meaning),
      ]),
    ),
  ];
  return formatMdx(filePath, lines.join('\n'));
};

export type ReferencePage = {
  readonly path: string;
  readonly contents: string;
};

/** Render the committed reference pages without writing them. */
export const renderReferencePages = async (): Promise<ReferencePage[]> => {
  const cliPath = resolve(repoRoot, 'docs/site/reference/cli.mdx');
  const evalJsonPath = resolve(repoRoot, 'docs/site/reference/eval-json.mdx');
  const errorCodesPath = resolve(repoRoot, 'docs/site/reference/error-codes.mdx');
  const evalSchemaPath = resolve(repoRoot, 'docs/site/schemas/eval/v1.json');
  return [
    { path: cliPath, contents: await renderCliReference(cliPath) },
    { path: evalJsonPath, contents: await renderEvalJsonReference(evalJsonPath) },
    { path: errorCodesPath, contents: await renderErrorCodesReference(errorCodesPath) },
    { path: evalSchemaPath, contents: await renderEvalSetupSchema() },
  ];
};

const main = async (): Promise<void> => {
  for (const page of await renderReferencePages()) {
    await mkdir(dirname(page.path), { recursive: true });
    await writeFile(page.path, page.contents);
    process.stdout.write(`Wrote ${relative(repoRoot, page.path)}\n`);
  }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
