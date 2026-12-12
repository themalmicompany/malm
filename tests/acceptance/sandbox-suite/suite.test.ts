import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import { parseEnvFile, resolveSuiteKeys } from './env-file.ts';
import { baseEnvironment, readResultsOutcome } from './malm.ts';
import { checkSuiteEval, loadSuiteEvals, suiteEvals } from './evals.ts';
import {
  describeResultsExit,
  emptyObservation,
  isTerminalStatus,
  modelKeyEnv,
  parseSuiteArguments,
  planLines,
  requiredKeyNames,
  sandboxes,
  selectSandbox,
  suiteChecks,
  verdictFor,
  type Sandbox,
  type SuiteCheck,
  type SuiteCheckId,
} from './suite.ts';

const canaryDirectory = fileURLToPath(new URL('../canary/evals', import.meta.url));

const loadingSandbox = (): Sandbox => {
  const result = selectSandbox('kubernetes');
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.sandbox;
};

const checkFor = (id: SuiteCheckId, sandbox: Sandbox): SuiteCheck => {
  const check = suiteChecks(sandbox).find((entry) => entry.id === id);
  if (check === undefined) {
    throw new Error(`No check ${id}`);
  }
  return check;
};

describe('arguments', () => {
  test('a sandbox and the plan flag parse with the documented defaults', () => {
    const result = parseSuiteArguments(['--sandbox', 'kubernetes', '--plan']);
    if (!result.ok) {
      throw new Error(result.message);
    }
    expect(result.options).toStrictEqual({
      sandbox: 'kubernetes',
      plan: true,
      timeoutSeconds: 1800,
      output: null,
      help: false,
    });
  });

  test('a timeout and output directory are read as written', () => {
    const result = parseSuiteArguments([
      '--sandbox',
      'kubernetes',
      '--timeout',
      '600',
      '--output',
      '/tmp/suite',
    ]);
    if (!result.ok) {
      throw new Error(result.message);
    }
    expect(result.options.timeoutSeconds).toBe(600);
    expect(result.options.output).toBe('/tmp/suite');
  });

  test('a missing sandbox, an unknown flag and a short timeout fail with usage', () => {
    for (const argv of [
      [],
      ['--plan'],
      ['--sandbox', 'kubernetes', '--nope'],
      ['--sandbox', 'kubernetes', '--timeout', '5'],
    ]) {
      const result = parseSuiteArguments(argv);
      expect(result.ok, argv.join(' ')).toBe(false);
      if (!result.ok) {
        expect(result.message).toContain('Usage: pnpm suite:sandbox');
      }
    }
  });
});

describe('sandbox selection', () => {
  test('kubernetes is the only supported sandbox', () => {
    const supported = sandboxes
      .filter((sandbox) => sandbox.supported)
      .map((sandbox) => sandbox.name);
    expect(supported).toStrictEqual(['kubernetes']);
  });

  test('kubernetes hides the model key today and records the step 8 change', () => {
    const sandbox = loadingSandbox();
    expect(sandbox.modelKey).toBe('absent');
    expect(sandbox.modelKeyReason).toContain('Step 8');
  });

  test('a planned provider fails with the step that lands it and its key name', () => {
    const e2b = selectSandbox('e2b');
    expect(e2b.ok).toBe(false);
    if (!e2b.ok) {
      expect(e2b.message).toContain('step 4');
      expect(e2b.message).toContain('Supported now: kubernetes');
    }
    const planned = sandboxes.filter((sandbox) => !sandbox.supported);
    expect(planned.map((sandbox) => sandbox.providerKeyEnv)).toStrictEqual([
      'E2B_API_KEY',
      'DAYTONA_API_KEY',
    ]);
  });

  test('an unknown sandbox lists what is supported and planned', () => {
    const result = selectSandbox('modal');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('Unknown sandbox "modal"');
      expect(result.message).toContain('Planned: e2b, daytona');
    }
  });
});

describe('checks', () => {
  test('all seven checks appear in the documented order', () => {
    const ids = suiteChecks(loadingSandbox()).map((check) => check.id);
    expect(ids).toStrictEqual([
      'passing',
      'failing',
      'mcp',
      'cancel',
      'model-key',
      'evidence',
      'leftovers',
    ]);
  });

  test('the model-key check states the sandbox expectation', () => {
    const sandbox = loadingSandbox();
    expect(checkFor('model-key', sandbox).expected).toBe('absent in the sandbox');
  });

  test('the checks name exactly the evals the suite runs', () => {
    const names = new Set(
      suiteChecks(loadingSandbox()).flatMap((check) =>
        check.evalName === null ? [] : [check.evalName],
      ),
    );
    expect([...names]).toStrictEqual(suiteEvals.map((pick) => pick.name));
  });

  test('only the model key is required before a provider sandbox lands', () => {
    expect(requiredKeyNames(loadingSandbox())).toStrictEqual([modelKeyEnv]);
  });

  test('passing, failing and MCP results follow the expected --check exit code', () => {
    const sandbox = loadingSandbox();
    expect(
      verdictFor(checkFor('passing', sandbox), { ...emptyObservation(), resultsExit: 0 }, sandbox),
    ).toBe('ok');
    expect(
      verdictFor(checkFor('passing', sandbox), { ...emptyObservation(), resultsExit: 2 }, sandbox),
    ).toBe('bad');
    expect(
      verdictFor(
        checkFor('passing', sandbox),
        { ...emptyObservation(), resultsExit: null },
        sandbox,
      ),
    ).toBe('bad');
    expect(
      verdictFor(checkFor('failing', sandbox), { ...emptyObservation(), resultsExit: 2 }, sandbox),
    ).toBe('ok');
    expect(
      verdictFor(checkFor('failing', sandbox), { ...emptyObservation(), resultsExit: 0 }, sandbox),
    ).toBe('bad');
    expect(
      verdictFor(checkFor('mcp', sandbox), { ...emptyObservation(), resultsExit: 3 }, sandbox),
    ).toBe('bad');
  });

  test('cancel needs a cancelled execution', () => {
    const sandbox = loadingSandbox();
    expect(
      verdictFor(
        checkFor('cancel', sandbox),
        { ...emptyObservation(), status: 'cancelled' },
        sandbox,
      ),
    ).toBe('ok');
    expect(
      verdictFor(
        checkFor('cancel', sandbox),
        { ...emptyObservation(), status: 'completed' },
        sandbox,
      ),
    ).toBe('bad');
    expect(verdictFor(checkFor('cancel', sandbox), emptyObservation(), sandbox)).toBe('bad');
  });

  test('the model key must be seen clear where the sandbox hides it', () => {
    const hiding = loadingSandbox();
    expect(
      verdictFor(
        checkFor('model-key', hiding),
        { ...emptyObservation(), modelKeyFound: false },
        hiding,
      ),
    ).toBe('ok');
    expect(
      verdictFor(
        checkFor('model-key', hiding),
        { ...emptyObservation(), modelKeyFound: true },
        hiding,
      ),
    ).toBe('bad');
    expect(verdictFor(checkFor('model-key', hiding), emptyObservation(), hiding)).toBe('bad');

    const delivering: Sandbox = { ...hiding, modelKey: 'present' };
    expect(
      verdictFor(
        checkFor('model-key', delivering),
        { ...emptyObservation(), modelKeyFound: true },
        delivering,
      ),
    ).toBe('ok');
    expect(
      verdictFor(
        checkFor('model-key', delivering),
        { ...emptyObservation(), modelKeyFound: false },
        delivering,
      ),
    ).toBe('bad');
  });

  test('evidence must have no problems and nothing may be left running', () => {
    const sandbox = loadingSandbox();
    expect(
      verdictFor(
        checkFor('evidence', sandbox),
        { ...emptyObservation(), evidenceProblems: [] },
        sandbox,
      ),
    ).toBe('ok');
    expect(
      verdictFor(
        checkFor('evidence', sandbox),
        { ...emptyObservation(), evidenceProblems: ['no task trajectory'] },
        sandbox,
      ),
    ).toBe('bad');
    expect(verdictFor(checkFor('evidence', sandbox), emptyObservation(), sandbox)).toBe('bad');
    expect(
      verdictFor(
        checkFor('leftovers', sandbox),
        { ...emptyObservation(), leftoverSandboxes: 0 },
        sandbox,
      ),
    ).toBe('ok');
    expect(
      verdictFor(
        checkFor('leftovers', sandbox),
        { ...emptyObservation(), leftoverSandboxes: 2 },
        sandbox,
      ),
    ).toBe('bad');
  });

  test('a plan names the keys without carrying their values', () => {
    const sandbox = loadingSandbox();
    const lines = planLines(sandbox, suiteChecks(sandbox), [
      { name: modelKeyEnv, present: true },
    ]).join('\n');
    expect(lines).toContain(`${modelKeyEnv} (found)`);
    expect(lines).toContain('No network calls, no server and no model spend in plan mode.');
    expect(lines).not.toContain('sk-live-value');
  });
});

test('a failed check and a failed call are told apart by the result envelope', () => {
  const passed = '{"schema_version":"2.0.0","ok":true,"data":{"verdict":"passed"}}';
  expect(readResultsOutcome(passed, 0)).toStrictEqual({ code: 0, failure: null });
  expect(readResultsOutcome(passed, 2)).toStrictEqual({ code: 2, failure: null });
  expect(
    readResultsOutcome(
      '{"ok":false,"error":{"code":"EXECUTION_OPTIONS_INVALID","message":"bad ids"}}',
      2,
    ),
  ).toStrictEqual({ code: 2, failure: 'EXECUTION_OPTIONS_INVALID: bad ids' });
  expect(readResultsOutcome('', 2)).toStrictEqual({ code: 2, failure: 'exit 2' });
  expect(readResultsOutcome(passed, 1)).toStrictEqual({ code: 1, failure: 'exit 1' });
});

test('a failed results read keeps the CLI failure detail', () => {
  expect(describeResultsExit(0)).toBe('checks passed (exit 0)');
  expect(describeResultsExit(2)).toBe('checks failed (exit 2)');
  expect(describeResultsExit(3)).toBe('incomplete (exit 3)');
  expect(describeResultsExit(1, 'EXECUTION_UNAVAILABLE: try again')).toBe(
    'EXECUTION_UNAVAILABLE: try again',
  );
});

test('completed, failed, cancelled and unknown executions are terminal', () => {
  expect(['completed', 'failed', 'cancelled', 'unknown'].every(isTerminalStatus)).toBe(true);
  expect(['queued', 'preparing', 'running', 'stopping'].some(isTerminalStatus)).toBe(false);
});

test('every child environment drops the suite keys and pins MALM_HOME', () => {
  const base = baseEnvironment(
    'tmp-home',
    { MALM_API_KEY: 'job-key' },
    {
      ANTHROPIC_API_KEY_DUC: 'model-key',
      ANTHROPIC_API_KEY: 'alias',
      E2B_API_KEY: 'e2b',
      DAYTONA_API_KEY: 'daytona',
      MALM_API_ORIGIN: 'other-origin',
      PATH: '/bin',
    },
  );
  expect(base).toStrictEqual({ PATH: '/bin', MALM_HOME: 'tmp-home', MALM_API_KEY: 'job-key' });
});

describe('the repo .env', () => {
  test('only the requested names are read, with the last assignment winning', () => {
    const parsed = parseEnvFile(
      [
        '# other secrets stay out',
        'ANTHROPIC_API_KEY_DUC=first',
        'E2B_API_KEY="quoted"',
        'export DAYTONA_API_KEY=exported',
        'ANTHROPIC_API_KEY_DUC=second # trailing note',
        'OPENROUTER_API_KEY=ignored',
      ].join('\n'),
      ['ANTHROPIC_API_KEY_DUC', 'E2B_API_KEY', 'DAYTONA_API_KEY'],
    );
    expect(parsed).toStrictEqual({
      ANTHROPIC_API_KEY_DUC: 'second',
      E2B_API_KEY: 'quoted',
      DAYTONA_API_KEY: 'exported',
    });
    expect(parseEnvFile('EMPTY=# note', ['EMPTY'])).toStrictEqual({ EMPTY: '' });
  });

  test('the environment wins over the file and a missing file is not an error', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sandbox-suite-env-'));
    try {
      expect(await resolveSuiteKeys(directory, {})).toStrictEqual({});
      await writeFile(join(directory, '.env'), 'ANTHROPIC_API_KEY_DUC=from-file\n', 'utf8');
      expect(await resolveSuiteKeys(directory, {})).toStrictEqual({
        ANTHROPIC_API_KEY_DUC: 'from-file',
      });
      expect(
        await resolveSuiteKeys(directory, { ANTHROPIC_API_KEY_DUC: 'from-environment' }),
      ).toStrictEqual({ ANTHROPIC_API_KEY_DUC: 'from-environment' });
      expect(await resolveSuiteKeys(directory, { ANTHROPIC_API_KEY_DUC: '' })).toStrictEqual({
        ANTHROPIC_API_KEY_DUC: 'from-file',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('the canary evals the suite starts from', () => {
  test('one passing, one failing and one MCP eval exist and match their picks', async () => {
    const loaded = await loadSuiteEvals(canaryDirectory);
    expect(loaded.map((entry) => entry.pick.check)).toStrictEqual(['passing', 'failing', 'mcp']);
    for (const entry of loaded) {
      expect(entry.config.agents[0]?.kind).toBe('claude');
      expect(entry.config.interface.kind).toBe(entry.pick.interfaceKind);
      expect(entry.config.settings).toStrictEqual({ concurrency: 1, repetitions: 1 });
      expect(entry.config.source?.kind).toBe('npm');
    }
  });

  test('a pick whose interface changed is rejected with the file to update', async () => {
    const [passing] = await loadSuiteEvals(canaryDirectory);
    if (passing === undefined) {
      throw new Error('No passing eval loaded');
    }
    expect(() => {
      checkSuiteEval({ ...passing.pick, interfaceKind: 'mcp-stdio' }, passing.config);
    }).toThrow('update tests/acceptance/sandbox-suite/evals.ts');
  });
});
