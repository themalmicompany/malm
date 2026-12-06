import { expect, test } from 'vitest';
import type { ShellSubmission } from '../../evidence/observations.schema.ts';
import type { CallObservations } from './call-observation-helpers.ts';
import { interpretShellSubmissions } from './interpret-shell-submissions.ts';

const evidence = [{ path: 'steps/task/agent/trajectory.jsonl', line: 1 }];

const submission = (id: string, command: string | null, overrides: Partial<ShellSubmission> = {}) =>
  ({
    id,
    command,
    state: 'completed',
    exit_code: 0,
    interpretation: 'pending',
    limitations: [],
    arguments: {},
    output: { ok: true },
    output_complete: true,
    json_valid: true,
    evidence,
    ...overrides,
  }) satisfies ShellSubmission;

const observations = (shell: ShellSubmission[]): CallObservations => ({
  shell,
  cli: [],
  mcp: [],
  call_coverage: 'partial',
  limitations: [],
});

test('attributes a simple command to the completed submission', async () => {
  const command = 'malm run --json';
  const result = await interpretShellSubmissions(
    observations([submission('call-1', command)]),
    'malm',
  );

  expect(result).toStrictEqual({
    shell: [{ ...submission('call-1', command), interpretation: 'parsed' }],
    cli: [
      {
        id: 'call-1:0',
        shell_call_id: 'call-1',
        source_start: 0,
        source_end: 15,
        command: ['malm', 'run', '--json'],
        arguments: {},
        output: { ok: true },
        output_complete: true,
        json_valid: true,
        evidence,
        execution: { status: 'known' },
        exit_attribution: { status: 'known' },
        output_attribution: { status: 'known' },
        exit_code: 0,
      },
    ],
    mcp: [],
    call_coverage: 'partial',
    limitations: [],
  });
});

test('keeps a pipeline result at submission level', async () => {
  const command = 'malm run | tee out.log';
  const result = await interpretShellSubmissions(
    observations([submission('call-2', command)]),
    'malm',
  );
  const reason = 'A pipeline exit/output does not establish each process result.';

  expect(result).toStrictEqual({
    shell: [
      {
        ...submission('call-2', command),
        interpretation: 'parsed',
        limitations: ['call-2:0: A pipeline exit/output does not establish each process result.'],
      },
    ],
    cli: [
      {
        id: 'call-2:0',
        shell_call_id: 'call-2',
        source_start: 0,
        source_end: 8,
        command: ['malm', 'run'],
        arguments: {},
        output: null,
        output_complete: false,
        json_valid: null,
        evidence,
        execution: { status: 'unknown', reason },
        exit_attribution: { status: 'unknown', reason },
        output_attribution: { status: 'unknown', reason },
        exit_code: null,
      },
    ],
    mcp: [],
    call_coverage: 'partial',
    limitations: [`Shell call call-2: call-2:0: ${reason}`],
  });
});

test('keeps and/or lists conditional for every candidate command', async () => {
  const command = 'malm lint && malm test || malm build';
  const result = await interpretShellSubmissions(
    observations([submission('call-3', command)]),
    'malm',
  );
  const reason =
    'Conditional, sequential or nested commands have only a submission-level result; individual execution is unknown.';

  expect(result).toStrictEqual({
    shell: [
      {
        ...submission('call-3', command),
        interpretation: 'parsed',
        limitations: [`call-3:0: ${reason}`, `call-3:13: ${reason}`, `call-3:26: ${reason}`],
      },
    ],
    cli: [
      {
        id: 'call-3:0',
        shell_call_id: 'call-3',
        source_start: 0,
        source_end: 9,
        command: ['malm', 'lint'],
        arguments: {},
        output: null,
        output_complete: false,
        json_valid: null,
        evidence,
        execution: { status: 'unknown', reason },
        exit_attribution: { status: 'unknown', reason },
        output_attribution: { status: 'unknown', reason },
        exit_code: null,
      },
      {
        id: 'call-3:13',
        shell_call_id: 'call-3',
        source_start: 13,
        source_end: 22,
        command: ['malm', 'test'],
        arguments: {},
        output: null,
        output_complete: false,
        json_valid: null,
        evidence,
        execution: { status: 'unknown', reason },
        exit_attribution: { status: 'unknown', reason },
        output_attribution: { status: 'unknown', reason },
        exit_code: null,
      },
      {
        id: 'call-3:26',
        shell_call_id: 'call-3',
        source_start: 26,
        source_end: 36,
        command: ['malm', 'build'],
        arguments: {},
        output: null,
        output_complete: false,
        json_valid: null,
        evidence,
        execution: { status: 'unknown', reason },
        exit_attribution: { status: 'unknown', reason },
        output_attribution: { status: 'unknown', reason },
        exit_code: null,
      },
    ],
    mcp: [],
    call_coverage: 'partial',
    limitations: [
      `Shell call call-3: call-3:0: ${reason}`,
      `Shell call call-3: call-3:13: ${reason}`,
      `Shell call call-3: call-3:26: ${reason}`,
    ],
  });
});

test('keeps a heredoc redirection unattributed', async () => {
  const command = 'cat > notes.txt <<EOF\nhello\nEOF';
  const result = await interpretShellSubmissions(
    observations([submission('call-4', command)]),
    'cat',
  );
  const reason = 'Redirection changes captured streams and may fail before the candidate starts.';

  expect(result).toStrictEqual({
    shell: [
      {
        ...submission('call-4', command),
        interpretation: 'parsed',
        limitations: [
          'call-4:0: Redirection changes captured streams and may fail before the candidate starts.',
        ],
      },
    ],
    cli: [
      {
        id: 'call-4:0',
        shell_call_id: 'call-4',
        source_start: 0,
        source_end: 3,
        command: ['cat'],
        arguments: {},
        output: null,
        output_complete: false,
        json_valid: null,
        evidence,
        execution: { status: 'unknown', reason },
        exit_attribution: { status: 'unknown', reason },
        output_attribution: { status: 'unknown', reason },
        exit_code: null,
      },
    ],
    mcp: [],
    call_coverage: 'partial',
    limitations: [`Shell call call-4: call-4:0: ${reason}`],
  });
});

test('decodes quoted literals without expanding them', async () => {
  const command = `malm run "a b" 'c d'`;
  const result = await interpretShellSubmissions(
    observations([submission('call-5', command)]),
    'malm',
  );

  expect(result).toStrictEqual({
    shell: [{ ...submission('call-5', command), interpretation: 'parsed' }],
    cli: [
      {
        id: 'call-5:0',
        shell_call_id: 'call-5',
        source_start: 0,
        source_end: 20,
        command: ['malm', 'run', 'a b', 'c d'],
        arguments: {},
        output: { ok: true },
        output_complete: true,
        json_valid: true,
        evidence,
        execution: { status: 'known' },
        exit_attribution: { status: 'known' },
        output_attribution: { status: 'known' },
        exit_code: 0,
      },
    ],
    mcp: [],
    call_coverage: 'partial',
    limitations: [],
  });
});

test('keeps command substitution arguments unresolved', async () => {
  const command = 'malm run $(date +%F)';
  const result = await interpretShellSubmissions(
    observations([submission('call-6', command)]),
    'malm',
  );
  const reason =
    'Arguments require shell expansion and have not been resolved. Conditional, sequential or nested commands have only a submission-level result; individual execution is unknown.';

  expect(result).toStrictEqual({
    shell: [
      {
        ...submission('call-6', command),
        interpretation: 'parsed',
        limitations: [`call-6:0: ${reason}`],
      },
    ],
    cli: [
      {
        id: 'call-6:0',
        shell_call_id: 'call-6',
        source_start: 0,
        source_end: 20,
        command: ['malm', 'run', null],
        arguments: {},
        output: null,
        output_complete: false,
        json_valid: null,
        evidence,
        execution: { status: 'unknown', reason },
        exit_attribution: { status: 'unknown', reason },
        output_attribution: { status: 'unknown', reason },
        exit_code: null,
      },
    ],
    mcp: [],
    call_coverage: 'partial',
    limitations: [`Shell call call-6: call-6:0: ${reason}`],
  });
});

test('rejects a submission with invalid shell syntax', async () => {
  const command = 'malm run "unterminated';
  const result = await interpretShellSubmissions(
    observations([submission('call-7', command)]),
    'malm',
  );
  const limitation =
    'Shell syntax is incomplete or unsupported by the Bash grammar. The full submission is retained.';

  expect(result).toStrictEqual({
    shell: [
      {
        ...submission('call-7', command),
        interpretation: 'invalid',
        limitations: [limitation],
      },
    ],
    cli: [],
    mcp: [],
    call_coverage: 'partial',
    limitations: [`Shell call call-7: ${limitation}`],
  });
});

const unknown = (reason: string) => ({
  execution: { status: 'unknown', reason },
  exit_attribution: { status: 'unknown', reason },
  output_attribution: { status: 'unknown', reason },
  exit_code: null,
  output: null,
  output_complete: false,
  json_valid: null,
});

test.each([
  {
    name: 'a merged stderr redirect and a trailing comment stay a direct call',
    command: 'malm run --json 2>&1 # note',
    limitations: [],
    cli: {
      id: 'call-1:0',
      source_start: 0,
      source_end: 15,
      command: ['malm', 'run', '--json'],
      execution: { status: 'known' },
      exit_attribution: { status: 'known' },
      output_attribution: { status: 'known' },
      exit_code: 0,
      output: { ok: true },
      output_complete: true,
      json_valid: true,
    },
  },
  {
    name: 'a background command with an environment assignment is unknown',
    command: 'FOO=1 malm run &',
    limitations: [
      'call-1:0: A background command may still be running when the shell returns. Command-local environment assignments have not been resolved.',
    ],
    cli: {
      id: 'call-1:0',
      source_start: 0,
      source_end: 14,
      command: ['malm', 'run'],
      ...unknown(
        'A background command may still be running when the shell returns. Command-local environment assignments have not been resolved.',
      ),
    },
  },
  {
    name: 'non-ASCII text before the command keeps UTF-16 source offsets',
    command: 'echo "é😀" ; malm run x',
    limitations: [
      'call-1:13: Conditional, sequential or nested commands have only a submission-level result; individual execution is unknown.',
    ],
    cli: {
      id: 'call-1:13',
      source_start: 13,
      source_end: 23,
      command: ['malm', 'run', 'x'],
      ...unknown(
        'Conditional, sequential or nested commands have only a submission-level result; individual execution is unknown.',
      ),
    },
  },
])('$name', async ({ command, limitations, cli }) => {
  const result = await interpretShellSubmissions(
    observations([submission('call-1', command)]),
    'malm',
  );

  expect(result).toStrictEqual({
    shell: [{ ...submission('call-1', command), interpretation: 'parsed', limitations }],
    cli: [{ shell_call_id: 'call-1', arguments: {}, evidence, ...cli }],
    mcp: [],
    call_coverage: 'partial',
    limitations: limitations.map((limitation) => `Shell call call-1: ${limitation}`),
  });
});
