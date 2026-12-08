import { readFileSync } from 'node:fs';
import {
  countOccurrences,
  findBlockedIncreases,
  findIncreases,
  findStalePaths,
  findViolations,
  formatOccurrence,
  formatViolation,
  isScanned,
} from '../../.github/scripts/vocabulary/check.ts';
import { retiredSchema } from '../../.github/scripts/vocabulary/check.schema.ts';
import { expect, test } from 'vitest';

const patterns = retiredSchema.parse(
  JSON.parse(
    readFileSync(new URL('../../.github/scripts/vocabulary/retired.json', import.meta.url), 'utf8'),
  ),
);

const file = (path: string, text: string) => ({ path, text });

const found = (words: readonly string[], path = 'apps/api/src/example.ts') => {
  const text = `${words.map((word) => `const ${word} = 1;`).join('\n')}\n`;
  return findViolations([file(path, text)], patterns, {}).flatMap((violation) =>
    violation.matches.map((match) => [match.word, match.patternId, match.replacement]),
  );
};

test.each([
  ['apps/api/src/queue.ts', true],
  ['packages/eval-contracts/src/index.ts', true],
  ['fixtures/docs-agent/discovery/eval.json', true],
  ['plugins/malm/plugin.json', true],
  ['plugins/malm/skills/malm-evaluation/SKILL.md', false],
  ['apps/api/migrations/0001_init.sql', false],
  ['docs/site/reference/cli.mdx', false],
  ['docs/site/schemas/eval/v1.json', false],
  ['README.md', false],
  ['tests/ci/vocabulary.test.ts', false],
])('isScanned(%s) is %s', (path, scanned) => {
  expect(isScanned(path)).toBe(scanned);
});

test('a retired word outside the allowlist fails with every match', () => {
  const violations = findViolations(
    [file('apps/api/src/example.ts', 'const runId = 1;\nconst runId = 2;\n')],
    patterns,
    {},
  );
  expect(violations).toStrictEqual([
    {
      path: 'apps/api/src/example.ts',
      patternId: 'run-id',
      allowed: 0,
      found: 2,
      matches: [
        {
          path: 'apps/api/src/example.ts',
          line: 1,
          column: 7,
          word: 'runId',
          patternId: 'run-id',
          replacement: 'executionId',
        },
        {
          path: 'apps/api/src/example.ts',
          line: 2,
          column: 7,
          word: 'runId',
          patternId: 'run-id',
          replacement: 'executionId',
        },
      ],
    },
  ]);
});

test('an allowed count reports every match, not only the excess', () => {
  const violations = findViolations(
    [file('apps/api/src/example.ts', 'const runId = 1;\nconst runId = 2;\nconst runId = 3;\n')],
    patterns,
    { 'apps/api/src/example.ts': { 'run-id': 1 } },
  );
  expect(violations).toHaveLength(1);
  expect(violations[0]?.allowed).toBe(1);
  expect(violations[0]?.found).toBe(3);
  expect(violations[0]?.matches).toHaveLength(3);
});

test('a decrease passes without editing the allowlist', () => {
  const files = [file('apps/api/src/example.ts', 'const runId = 1;\n')];
  expect(
    findViolations(files, patterns, { 'apps/api/src/example.ts': { 'run-id': 1 } }),
  ).toStrictEqual([]);
  expect(
    findViolations(files, patterns, { 'apps/api/src/example.ts': { 'run-id': 5 } }),
  ).toStrictEqual([]);
});

test('the verb run stays legal', () => {
  const text =
    'run(command);\nrunCommand(command);\n/** Runs the command. */\n// The worker runs once.\n';
  expect(findViolations([file('apps/api/src/example.ts', text)], patterns, {})).toStrictEqual([]);
});

test.each([['GITHUB_RUN_ID'], ['runs-on'], ['runCommand'], ['runs'], ['Runs']])(
  '%s is not a retired identifier',
  (word) => {
    expect(
      findViolations([file('apps/api/src/example.ts', `const x = ${word};\n`)], patterns, {}),
    ).toStrictEqual([]);
  },
);

test.each([
  ['assessmentId', 'assessment', 'gradeId'],
  ['coding_agent_index', 'coding-agent', 'agent_index'],
  ['automatic_judge_action', 'judge', 'review_action'],
  ['RunError', 'run-type', 'ExecutionError'],
  ['JUDGE_MODEL', 'judge-constant', 'REVIEW_MODEL'],
  ['llmJudge', 'judge-type', 'llmReview'],
  ['defaultCodingAgent', 'coding-agent-type', 'defaultAgent'],
  ['review_expectation', 'review-expectation', 'expectation'],
  ['judged', 'judge', 'reviewed'],
  ['judging', 'judge', 'reviewing'],
  ['listRuns', 'runs-identifier', 'listExecutions'],
  ['/runs/', 'runs-path', '/executions/'],
] as const)('%s is retired as %s', (word, patternId, replacement) => {
  const matches = found([word]);
  expect(matches).toHaveLength(1);
  expect([matches[0]?.[1], matches[0]?.[2]]).toStrictEqual([patternId, replacement]);
});

test.each([
  ['EvalRunRecord', 'runs-identifier', 'EvalExecutionRecord'],
  ['readRunRecord', 'runs-identifier', 'readExecutionRecord'],
  ['JudgeRunOptions', 'runs-identifier', 'JudgeExecutionOptions'],
  ['describeRunError', 'runs-identifier', 'describeExecutionError'],
  ['getRunTrials', 'runs-identifier', 'getExecutionTrials'],
  ['publicRunErrorSchema', 'runs-identifier', 'publicExecutionErrorSchema'],
  ['ReportRun', 'runs-identifier', 'ReportExecution'],
  ['currentRunId', 'runs-identifier', 'currentExecutionId'],
  ['runIdSchema', 'run-id', 'executionId'],
  ['RunOptions', 'run-type', 'ExecutionOptions'],
] as const)('%s catches its retired run identifier', (word, patternId, replacement) => {
  expect(
    found([word]).some(([, id, suggested]) => id === patternId && suggested === replacement),
  ).toBe(true);
});

test.each([
  ['runAsUser'],
  ['podRunAsUser'],
  ['podRunAsNonRoot'],
  ['shouldRun'],
  ['canRun'],
  ['willRun'],
  ['mustRun'],
  ['mayRun'],
  ['toRun'],
  ['beforeRun'],
  ['dryRun'],
] as const)('%s is not a retired run identifier', (word) => {
  expect(found([word]).filter(([, patternId]) => patternId?.startsWith('run'))).toStrictEqual([]);
});

test('a GitHub actions runs URL is not a retired path', () => {
  const url = 'https://api.github.com/repos/themalmicompany/malm/actions/runs/123456789';
  expect(
    findViolations([file('apps/api/src/example.ts', `const url = '${url}';\n`)], patterns, {}),
  ).toStrictEqual([]);
});

test('the prose "agent" is not a retired identifier', () => {
  // Split so the repo-wide wording check stays clean.
  const text = '// The coding' + ' agent copies files.\n/** Coding' + ' agent output. */\n';
  expect(findViolations([file('apps/api/src/example.ts', text)], patterns, {})).toStrictEqual([]);
});

test.each([
  ['runId', 'executionId'],
  ['runIds', 'executionIds'],
  ['codingAgent', 'agent'],
  ['assessment_id', 'grade_id'],
  ['clerk_org_id', 'org_id'],
  ['clerkUserId', 'userId'],
  ['ClerkOrganization', 'Organization'],
  ['judgeBudgets', 'reviewBudgets'],
] as const)('%s suggests %s', (word, replacement) => {
  const matches = found([word]);
  expect(matches).toHaveLength(1);
  expect(matches[0]?.[2]).toBe(replacement);
});

test('a raised count is reported so --update can refuse it', () => {
  const counts = { 'apps/api/src/example.ts': { judge: 2 } };
  expect(findIncreases(counts, { 'apps/api/src/example.ts': { judge: 1 } })).toStrictEqual([
    { path: 'apps/api/src/example.ts', patternId: 'judge', allowed: 1, found: 2 },
  ]);
  expect(findIncreases(counts, { 'apps/api/src/example.ts': { judge: 2 } })).toStrictEqual([]);
});

test('an allowlist path that is no longer scanned is stale', () => {
  expect(
    findStalePaths(
      { 'apps/api/src/gone.ts': { judge: 1 }, 'apps/api/src/kept.ts': { judge: 1 } },
      new Set(['apps/api/src/kept.ts']),
    ),
  ).toStrictEqual(['apps/api/src/gone.ts']);
});

test('a rename may move counts to a new path when they do not exceed the removed counts', () => {
  const allowlist = { 'apps/api/src/old.ts': { judge: 2 } };
  const scannedPaths = new Set(['apps/api/src/new.ts']);
  expect(findBlockedIncreases([], allowlist, scannedPaths)).toStrictEqual([]);
  for (const found of [2, 1]) {
    expect(
      findBlockedIncreases(
        [{ path: 'apps/api/src/new.ts', patternId: 'judge', allowed: 0, found }],
        allowlist,
        scannedPaths,
      ),
    ).toStrictEqual([]);
  }
});

test('a new path that grows beyond the removed counts is refused', () => {
  const allowlist = { 'apps/api/src/old.ts': { judge: 1 } };
  const scannedPaths = new Set(['apps/api/src/new.ts']);
  expect(
    findBlockedIncreases(
      [{ path: 'apps/api/src/new.ts', patternId: 'judge', allowed: 0, found: 2 }],
      allowlist,
      scannedPaths,
    ),
  ).toStrictEqual([{ path: 'apps/api/src/new.ts', patternId: 'judge', allowed: 0, found: 2 }]);
});

test('an increase on an existing path always needs --allow-increase', () => {
  const allowlist = { 'apps/api/src/example.ts': { judge: 1 } };
  const scannedPaths = new Set(['apps/api/src/example.ts']);
  expect(
    findBlockedIncreases(
      [{ path: 'apps/api/src/example.ts', patternId: 'judge', allowed: 1, found: 2 }],
      allowlist,
      scannedPaths,
    ),
  ).toStrictEqual([{ path: 'apps/api/src/example.ts', patternId: 'judge', allowed: 1, found: 2 }]);
});

test('counts include only files with matches', () => {
  expect(
    countOccurrences(
      [
        file('apps/api/src/example.ts', 'const runId = 1;\nconst judge = 2;\nconst run = 3;\n'),
        file('apps/api/src/clean.ts', 'const executionId = 1;\n'),
      ],
      patterns,
    ),
  ).toStrictEqual({ 'apps/api/src/example.ts': { judge: 1, 'run-id': 1 } });
});

test('the message names the file, line, word, replacement and the glossary', () => {
  const [violation] = findViolations(
    [file('apps/api/src/example.ts', 'const runId = 1;\n')],
    patterns,
    {},
  );
  expect(violation).toBeDefined();
  if (violation === undefined) {
    throw new Error('expected one violation');
  }
  const [match] = violation.matches;
  if (match === undefined) {
    throw new Error('expected one match');
  }
  expect(formatOccurrence(match)).toBe(
    'apps/api/src/example.ts:1:7  runId -> executionId (run-id); see the vocabulary in CONTRIBUTING.md',
  );
  expect(formatViolation(violation)).toBe('apps/api/src/example.ts  run-id: 0 allowed, 1 found');
});

test('Helm in a CLI user-facing string fails; comments, tests and other apps do not', () => {
  const text = "// Helm key\nconst message = 'Helm could not install.';\nrun('x'); // Helm note\n";
  const helm = (path: string) =>
    findViolations([file(path, text)], patterns, {}).flatMap((violation) =>
      violation.matches.map((match) => [match.path, match.line, match.patternId]),
    );
  expect(helm('apps/cli/src/server/lifecycle.ts')).toStrictEqual([
    ['apps/cli/src/server/lifecycle.ts', 2, 'helm'],
  ]);
  expect(helm('apps/cli/src/server/lifecycle.test.ts')).toStrictEqual([]);
  expect(helm('infra/images/local-runtime-images.ts')).toStrictEqual([]);
});
