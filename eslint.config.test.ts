import { expect, test } from 'vitest';
import { ESLint } from 'eslint';

test('tests use Vitest assertions instead of Node assert imports', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const sources = [
    ...['node:assert', 'node:assert/strict', 'assert', 'assert/strict'].map(
      (name) => `import assert from '${name}'; assert(true);`,
    ),
    "import { expect } from 'vitest'; expect(true).toBe(true);",
  ];
  const violations = await Promise.all(
    sources.map(async (source) => {
      const [result] = await eslint.lintText(source, {
        filePath: 'apps/evals/src/agents/codex/mcp-readiness.test.ts',
      });
      return result.messages
        .filter((message) => message.ruleId === 'no-restricted-imports')
        .map((message) => message.message);
    }),
  );
  const message =
    'Use Vitest expect for assertions; prefer full-object toStrictEqual and expect.assert for type narrowing.';
  expect(violations).toStrictEqual([
    [`'node:assert' import is restricted from being used. ${message}`],
    [`'node:assert/strict' import is restricted from being used. ${message}`],
    [`'assert' import is restricted from being used. ${message}`],
    [`'assert/strict' import is restricted from being used. ${message}`],
    [],
  ]);
});

test('report renderers reject includes classification but allow array membership and UI search', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const sources = [
    ['render-trace.ts', "const message = 'text'; message.includes('<environment_context>');"],
    ['render-trace.ts', "const message = 'text'; message['includes']('marker');"],
    ['render-trace.ts', "['user', 'system'].includes('user');"],
    ['report.ts', "const query = 'text'; query.includes('search');"],
  ];
  const violations = await Promise.all(
    sources.map(async ([file, source]) => {
      const [result] = await eslint.lintText(source, {
        filePath: `apps/evals/src/results/html/trace/${file}`,
      });
      return result.messages
        .filter((message) => message.ruleId === 'no-restricted-syntax')
        .map((message) => message.message);
    }),
  );
  const message =
    'Do not classify recorded content with includes(). Use structured evidence fields; preserve unknown content as recorded.';
  expect(violations).toStrictEqual([[message], [message], [], []]);
});

test('report copy rejects middle-dot separators without rejecting recorded data', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const sources = [
    "console.log('20/21 passed · 1 failed');",
    'console.log(`20/21 passed · ${1} failed`);',
    "console.log('passed \\u00b7 failed');",
    "console.log('passed &middot; failed');",
    "console.log('passed &#183; failed');",
    "console.log('passed &#xB7; failed');",
    "console.log('20/21 passed, 1 failed');",
    'console.log(event.data);',
  ];
  const violations = await Promise.all(
    sources.map(async (source) => {
      const [result] = await eslint.lintText(source, {
        filePath: 'apps/evals/src/results/html/report.ts',
      });
      return result.messages
        .filter((message) => message.ruleId === 'no-restricted-syntax')
        .map((message) => message.message);
    }),
  );
  const message =
    'Do not use middle-dot separators in report copy. Use layout, separate labels, or a sentence.';
  expect(violations).toStrictEqual([
    [message],
    [message],
    [message],
    [message],
    [message],
    [message],
    [],
    [],
  ]);
});

test('JavaScript source files are rejected everywhere outside generated output', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const [result] = await eslint.lintText("export const value = 'source';", {
    filePath: 'apps/evals/src/results/html/report.js',
  });
  expect(result.messages.map((message) => message.message)).toStrictEqual([
    'Project runtime source must be written in TypeScript.',
  ]);
});

test('boundary schemas infer data types while internal code can use ordinary types', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const sources = [
    [
      'agent-target.schema.ts',
      "import { z } from 'zod'; const agentTargetSchema = z.enum(['codex']); type AgentTarget = z.infer<typeof agentTargetSchema>;",
    ],
    ['agent-target.ts', "export type AgentTarget = 'codex';"],
    ['agent-target.ts', 'export interface AgentTarget { name: string }'],
    ['agent-target.schema.ts', 'export interface AgentTarget { name: string }'],
  ];
  const violations = await Promise.all(
    sources.map(async ([file, source]) => {
      const [result] = await eslint.lintText(source, {
        filePath: file.endsWith('.schema.ts')
          ? 'packages/eval-contracts/src/results/grade.schema.ts'
          : 'apps/cli/src/errors.ts',
      });
      return result.messages
        .filter((message) => message.ruleId === 'malm/schema-derived-types')
        .map((message) => message.message);
    }),
  );
  expect(violations).toStrictEqual([
    [],
    [],
    [],
    ['Do not define interfaces. Export a Zod schema and infer its type with z.infer.'],
  ]);
});

test('Zod schemas stay in schema files and validate untrusted input', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const sources = [
    [
      'agent-target.schema.ts',
      "import { z } from 'zod'; export const agentTargetSchema = z.enum(['codex']);",
    ],
    [
      'agent-target.ts',
      "import { z } from 'zod'; export const agentTargetSchema = z.enum(['codex']);",
    ],
    [
      'errors.ts',
      "const isMissing = (error: RuntimeValue) => typeof error === 'object' && 'code' in error;",
    ],
  ];
  const violations = await Promise.all(
    sources.map(async ([file, source]) => {
      const [result] = await eslint.lintText(source, {
        filePath: file.endsWith('.schema.ts')
          ? 'packages/eval-contracts/src/results/grade.schema.ts'
          : 'apps/cli/src/errors.ts',
      });
      return result.messages
        .filter((message) => message.ruleId?.startsWith('malm/'))
        .map((message) => message.message);
    }),
  );
  expect(violations).toStrictEqual([
    [],
    ['Define Zod schemas in a .schema.ts file, then import the schema where it is used.'],
    [
      'Validate unknown or RuntimeValue input with an imported Zod schema instead of handwritten runtime checks.',
      'Validate unknown or RuntimeValue input with an imported Zod schema instead of handwritten runtime checks.',
    ],
  ]);
});

test('type-only imports, z.infer, and non-reflective property access are required', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const sources = [
    [
      'agent-target.schema.ts',
      "import { z } from 'zod'; type AgentTarget = z.output<typeof agentTargetSchema>; const agentTargetSchema = z.enum(['codex']);",
    ],
    ['errors.ts', "const code = Reflect.get(error, 'code');"],
    [
      'errors.ts',
      "import { RuntimeValue } from '@malm/contracts'; const value: RuntimeValue = null;",
    ],
  ];
  const violations = await Promise.all(
    sources.map(async ([file, source]) => {
      const [result] = await eslint.lintText(source, {
        filePath: file.endsWith('.schema.ts')
          ? 'packages/eval-contracts/src/results/grade.schema.ts'
          : 'apps/cli/src/errors.ts',
      });
      return result.messages
        .filter(
          (message) =>
            message.ruleId === 'zod/consistent-schema-output-type-style' ||
            message.ruleId === 'no-restricted-syntax' ||
            message.ruleId === '@typescript-eslint/consistent-type-imports',
        )
        .map((message) => message.message);
    }),
  );
  expect(violations).toStrictEqual([
    ['Use infer instead of output.'],
    ['Do not use Reflect. Validate untrusted values with Zod schemas.'],
    ['All imports in the declaration are only used as types. Use `import type`.'],
  ]);
});

test('finite string domains use Zod enums', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const sources = [
    "import { z } from 'zod'; export const agentTargetSchema = z.enum(['codex', 'claude']);",
    "import { z } from 'zod'; export const agentTargetSchema = z.union([z.literal('codex'), z.literal('claude')]);",
  ];
  const violations = await Promise.all(
    sources.map(async (source) => {
      const [result] = await eslint.lintText(source, {
        filePath: 'packages/eval-contracts/src/results/grade.schema.ts',
      });
      return result.messages
        .filter((message) => message.ruleId === 'zod/prefer-enum-over-literal-union')
        .map((message) => message.message);
    }),
  );
  expect(violations).toStrictEqual([
    [],
    ['Replace this union of string literals with `z.enum()`.'],
  ]);
});

test('discriminated unions compose named variant schemas', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const sources = [
    "import { z } from 'zod'; const httpResponseEvidenceSchema = z.object({ kind: z.literal('http-response') }); const robotsPolicyEvidenceSchema = z.object({ kind: z.literal('robots-policy') }); const evidenceSchema = z.discriminatedUnion('kind', [httpResponseEvidenceSchema, robotsPolicyEvidenceSchema]);",
    "import { z } from 'zod'; const evidenceSchema = z.discriminatedUnion('kind', [z.object({ kind: z.literal('http-response') })]);",
  ];
  const violations = await Promise.all(
    sources.map(async (source) => {
      const [result] = await eslint.lintText(source, {
        filePath: 'packages/eval-contracts/src/results/grade.schema.ts',
      });
      return result.messages
        .filter((message) => message.ruleId === 'malm/no-inline-discriminated-union-variants')
        .map((message) => message.message);
    }),
  );
  expect(violations).toStrictEqual([
    [],
    ['Define each discriminated-union variant as a named schema, then compose those schemas here.'],
  ]);
});

test('system error codes are read through errorCode instead of hand-written guards', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const sources = [
    "try { JSON.parse('{}'); } catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') { throw error; } }",
    "import { errorCode } from '@malm/os-compat'; try { JSON.parse('{}'); } catch (error) { if (errorCode(error) === 'ENOENT') { throw error; } }",
  ];
  const violations = await Promise.all(
    sources.map(async (source) => {
      const [result] = await eslint.lintText(source, {
        filePath: 'apps/cli/src/workspace/workspace-layout.ts',
      });
      return result.messages
        .filter((message) => message.ruleId === 'no-restricted-syntax')
        .map((message) => message.message);
    }),
  );
  expect(violations).toStrictEqual([
    [
      "Use errorCode(error) from '@malm/os-compat' instead of hand-written `'code' in error` guards.",
    ],
    [],
  ]);
});

test('guardrail rules cannot be disabled inline and every disable needs a reason', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const sources = [
    '// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- fixture\nexport const value = 1;',
    '// eslint-disable-next-line curly\nif (Math.random()) console.log(1);',
    '// eslint-disable-next-line curly -- single statement fixture\nif (Math.random()) console.log(1);',
  ];
  const violations = await Promise.all(
    sources.map(async (source) => {
      const [result] = await eslint.lintText(source, {
        filePath: 'packages/os-compat/src/errors.ts',
      });
      return result.messages
        .filter((message) => message.ruleId?.startsWith('@eslint-community/eslint-comments/'))
        .map((message) => message.ruleId);
    }),
  );
  expect(violations).toStrictEqual([
    ['@eslint-community/eslint-comments/no-restricted-disable'],
    ['@eslint-community/eslint-comments/require-description'],
    [],
  ]);
});

test('inline rule configuration cannot switch off guardrails', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const [result] = await eslint.lintText(
    "/* eslint no-restricted-syntax: off -- local override */\nexport const read = (error: Error) => 'code' in error;",
    { filePath: 'packages/os-compat/src/errors.ts' },
  );
  expect(result.messages.map((message) => message.ruleId)).toContain(
    '@eslint-community/eslint-comments/no-use',
  );
});

test('report renderers keep the errno guard ban', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const [result] = await eslint.lintText("export const read = (error: Error) => 'code' in error;", {
    filePath: 'apps/evals/src/results/html/render-markdown.ts',
  });
  expect(
    result.messages
      .filter((message) => message.ruleId === 'no-restricted-syntax')
      .map((message) => message.message),
  ).toStrictEqual([
    "Use errorCode(error) from '@malm/os-compat' instead of hand-written `'code' in error` guards.",
  ]);
});

test('source parses JSON through Zod while tests may call JSON.parse', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const ruleIds = async (filePath: string) => {
    const [result] = await eslint.lintText("export const value: unknown = JSON.parse('1');\n", {
      filePath,
    });
    return result.messages.map((message) => message.ruleId);
  };
  expect(await ruleIds('packages/os-compat/src/errors.ts')).toStrictEqual([
    'no-restricted-properties',
  ]);
  expect(await ruleIds('packages/os-compat/src/errors.test.ts')).toStrictEqual([]);
  expect(await ruleIds('packages/contracts/src/serialization/canonical-json.ts')).toStrictEqual([]);
});

test('size limits cannot be disabled inline', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const [result] = await eslint.lintText(
    '// eslint-disable-next-line max-params -- wide signature\nexport const add = (a: number, b: number, c: number, d: number) => a + b + c + d;\n',
    { filePath: 'packages/os-compat/src/errors.ts' },
  );
  expect(result.messages.map((message) => message.ruleId)).toStrictEqual([
    '@eslint-community/eslint-comments/no-restricted-disable',
  ]);
});

test('tests cannot be skipped, focused, left unfinished or run without an assertion', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const sources = [
    "import { test } from 'vitest'; test.todo('later');",
    "import { expect, test } from 'vitest'; test.skip('off', () => { expect(1).toBe(1); });",
    "import { describe, expect, test } from 'vitest'; describe.skip('off', () => { test('a', () => { expect(1).toBe(1); }); });",
    "import { expect, test } from 'vitest'; test.only('focus', () => { expect(1).toBe(1); });",
    "import { test } from 'vitest'; test('nothing checked', () => { console.log('ran'); });",
    "import { expect, test } from 'vitest'; test('checked', () => { expect(1).toBe(1); });",
  ];
  const violations = await Promise.all(
    sources.map(async (source) => {
      const [result] = await eslint.lintText(source, {
        filePath: 'packages/os-compat/src/errors.test.ts',
      });
      return result.messages.map((message) => message.ruleId);
    }),
  );
  expect(violations).toStrictEqual([
    ['vitest/warn-todo'],
    ['vitest/no-disabled-tests'],
    ['vitest/no-disabled-tests'],
    ['vitest/no-focused-tests'],
    ['vitest/expect-expect'],
    [],
  ]);
});

test('CLI code throws CliError instead of a bare Error', async () => {
  const eslint = new ESLint({ flags: ['unstable_native_nodejs_ts_config'] });
  const lint = async (filePath: string, source: string) => {
    const [result] = await eslint.lintText(source, { filePath });
    return result.messages
      .filter((message) => message.ruleId === 'no-restricted-syntax')
      .map((message) => message.message);
  };
  const message =
    'Throw a CliError (or a cliErrors helper) with a declared code and a hint, not a bare Error.';
  expect(
    await Promise.all([
      lint('apps/cli/src/presentation.ts', "throw new Error('failed');"),
      lint('apps/cli/src/presentation.ts', "throw new TypeError('failed');"),
      lint('apps/cli/src/commands.test.ts', "throw new Error('failed');"),
      lint('apps/api/src/cli-version.ts', "throw new Error('failed');"),
    ]),
  ).toStrictEqual([[message], [], [], []]);
});
