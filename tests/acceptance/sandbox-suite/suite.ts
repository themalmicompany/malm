/**
 * The shared sandbox suite: which sandboxes it can drive, what it checks and how
 * a check result reads. Everything here is pure, so the plan mode and the unit
 * tests exercise the same selection and result logic the real suite uses.
 *
 * Issue #144 step 3. Kubernetes is the only sandbox until the provider path lands
 * in step 4; a sandbox that is not supported yet fails before any server starts.
 */
import { parseArgs } from 'node:util';

/** The one model key the suite reads from the repo `.env`; it never reaches a trial. */
export const modelKeyEnv = 'ANTHROPIC_API_KEY_DUC';
/** The server-wide provider reads this variable, so the suite maps the key into it once. */
export const modelProviderKeyEnv = 'ANTHROPIC_API_KEY';
export const localOrigin = 'http://127.0.0.1:3100';
export const defaultTimeoutSeconds = 1800;
/** The CLI's own per-watch maximum. */
export const maxTimeoutSeconds = 2_147_483;

/** The only names the suite may read from the repo `.env` or the environment. */
export const suiteKeyNames = [modelKeyEnv, 'E2B_API_KEY', 'DAYTONA_API_KEY'] as const;
export type SuiteKeyName = (typeof suiteKeyNames)[number];

/**
 * Where the model key is expected while a trial runs. `absent` is the normal
 * case: the sandbox sees a per-trial grant, never the key. `present` is for a
 * sandbox that cannot hide it; the suite then proves delivery instead.
 */
export type ModelKeyExpectation = 'absent' | 'present';

export type Sandbox = {
  readonly name: string;
  readonly supported: boolean;
  /** Why the suite cannot drive this sandbox yet; required unless supported. */
  readonly unsupportedReason: string | null;
  /** The provider API key this sandbox needs once it is supported. */
  readonly providerKeyEnv: SuiteKeyName | null;
  readonly modelKey: ModelKeyExpectation;
  readonly modelKeyReason: string;
};

export const sandboxes: readonly Sandbox[] = [
  {
    name: 'kubernetes',
    supported: true,
    unsupportedReason: null,
    providerKeyEnv: null,
    modelKey: 'absent',
    modelKeyReason:
      'The model gateway holds the key and gives the trial a per-trial grant. Step 8 delivers the key into the trial pod; change this expectation when it does.',
  },
  {
    name: 'e2b',
    supported: false,
    unsupportedReason: 'The provider path lands in step 4 of #144.',
    providerKeyEnv: 'E2B_API_KEY',
    modelKey: 'absent',
    modelKeyReason: 'The provider proxy adds the key to model calls, so the sandbox holds nothing.',
  },
  {
    name: 'daytona',
    supported: false,
    unsupportedReason:
      'The provider path lands in step 4 of #144, and its free tier fails image builds.',
    providerKeyEnv: 'DAYTONA_API_KEY',
    modelKey: 'absent',
    modelKeyReason: 'The provider proxy swaps a placeholder for the key on the paid tier.',
  },
];

const supportedNames = () =>
  sandboxes
    .filter((sandbox) => sandbox.supported)
    .map((sandbox) => sandbox.name)
    .join(', ');
const plannedNames = () =>
  sandboxes
    .filter((sandbox) => !sandbox.supported)
    .map((sandbox) => sandbox.name)
    .join(', ');

type SandboxSelection =
  | { readonly ok: true; readonly sandbox: Sandbox }
  | { readonly ok: false; readonly message: string };

export const selectSandbox = (name: string): SandboxSelection => {
  const sandbox = sandboxes.find((entry) => entry.name === name);
  if (sandbox === undefined) {
    return {
      ok: false,
      message: `Unknown sandbox "${name}". Supported now: ${supportedNames()}. Planned: ${plannedNames()}.`,
    };
  }
  if (!sandbox.supported) {
    return {
      ok: false,
      message: `Sandbox "${name}" is not supported yet. ${sandbox.unsupportedReason ?? ''} Supported now: ${supportedNames()}.`,
    };
  }
  return { ok: true, sandbox };
};

/** The keys a run of this sandbox needs, in the only names the suite maps. */
export const requiredKeyNames = (sandbox: Sandbox): readonly SuiteKeyName[] =>
  sandbox.providerKeyEnv === null ? [modelKeyEnv] : [modelKeyEnv, sandbox.providerKeyEnv];

export type SuiteOptions = {
  readonly sandbox: string;
  readonly plan: boolean;
  readonly timeoutSeconds: number;
  readonly output: string | null;
  readonly help: boolean;
};

type ParsedArguments =
  | { readonly ok: true; readonly options: SuiteOptions }
  | { readonly ok: false; readonly message: string };

export const usageText = `Usage: pnpm suite:sandbox --sandbox <name> [--plan] [--timeout <seconds>] [--output <directory>]

Runs the shared sandbox checks with one command. Supported now: kubernetes.
Planned: e2b, daytona.

  --plan      Print the sandbox, keys and checks without starting a server
  --timeout   Bound each execution watch in seconds (default ${String(defaultTimeoutSeconds)})
  --output    Put evidence and logs in a new directory under this path
  --help      Print this message`;

type ParsedValues = {
  readonly sandbox?: string;
  readonly plan?: boolean;
  readonly timeout?: string;
  readonly output?: string;
  readonly help?: boolean;
};

const describeError = (error: unknown) =>
  error instanceof Error ? error.message : 'Invalid arguments.';

const helpOptions = (values: ParsedValues): SuiteOptions => ({
  sandbox: values.sandbox ?? '',
  plan: false,
  timeoutSeconds: defaultTimeoutSeconds,
  output: null,
  help: true,
});

const parseTimeout = (value: string | undefined): number | null => {
  const timeoutSeconds = value === undefined ? defaultTimeoutSeconds : Number(value);
  return Number.isInteger(timeoutSeconds) &&
    timeoutSeconds >= 60 &&
    timeoutSeconds <= maxTimeoutSeconds
    ? timeoutSeconds
    : null;
};

const validateArguments = (values: ParsedValues): ParsedArguments => {
  if (values.help === true) {
    return { ok: true, options: helpOptions(values) };
  }
  const sandbox = values.sandbox?.trim() ?? '';
  if (sandbox === '') {
    return { ok: false, message: `--sandbox is required.\n\n${usageText}` };
  }
  const timeoutSeconds = parseTimeout(values.timeout);
  if (timeoutSeconds === null) {
    return {
      ok: false,
      message: `--timeout must be a whole number of seconds from 60 to ${String(maxTimeoutSeconds)}.\n\n${usageText}`,
    };
  }
  return {
    ok: true,
    options: {
      sandbox,
      plan: values.plan === true,
      timeoutSeconds,
      output: values.output ?? null,
      help: false,
    },
  };
};

export const parseSuiteArguments = (argv: readonly string[]): ParsedArguments => {
  try {
    const { values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        sandbox: { type: 'string' },
        plan: { type: 'boolean' },
        timeout: { type: 'string' },
        output: { type: 'string' },
        help: { type: 'boolean' },
      },
    });
    return validateArguments(values);
  } catch (error) {
    return { ok: false, message: `${describeError(error)}\n\n${usageText}` };
  }
};

export type SuiteCheckId =
  'passing' | 'failing' | 'mcp' | 'cancel' | 'model-key' | 'evidence' | 'leftovers';

export type SuiteCheck = {
  readonly id: SuiteCheckId;
  readonly label: string;
  readonly evalName: string | null;
  readonly expected: string;
};

export const suiteChecks = (sandbox: Sandbox): readonly SuiteCheck[] => [
  {
    id: 'passing',
    label: 'passing trial',
    evalName: 'claude-cli-npm',
    expected: 'checks pass (exit 0)',
  },
  {
    id: 'failing',
    label: 'failing trial',
    evalName: 'claude-fail-call-limit',
    expected: 'checks fail (exit 2)',
  },
  {
    id: 'mcp',
    label: 'MCP trial',
    evalName: 'claude-mcp-stdio-npm',
    expected: 'checks pass (exit 0)',
  },
  {
    id: 'cancel',
    label: 'cancel mid-trial',
    evalName: 'claude-cli-npm',
    expected: 'cancelled while running',
  },
  {
    id: 'model-key',
    label: 'model key',
    evalName: null,
    expected: `${sandbox.modelKey} in the sandbox`,
  },
  {
    id: 'evidence',
    label: 'evidence complete',
    evalName: 'claude-cli-npm',
    expected: 'every recorded file present',
  },
  {
    id: 'leftovers',
    label: 'nothing left running',
    evalName: null,
    expected: 'no trial, reviewer or child sandboxes',
  },
];

export type Verdict = 'ok' | 'bad';

/** What one check observed; `null` means the suite could not observe it. */
export type Observation = {
  readonly resultsExit: number | null;
  readonly status: string | null;
  readonly modelKeyFound: boolean | null;
  readonly evidenceProblems: readonly string[] | null;
  readonly leftoverSandboxes: number | null;
};

export const emptyObservation = (): Observation => ({
  resultsExit: null,
  status: null,
  modelKeyFound: null,
  evidenceProblems: null,
  leftoverSandboxes: null,
});

const resultsVerdict = (observed: Observation, expectedExit: number): Verdict =>
  observed.resultsExit === expectedExit ? 'ok' : 'bad';
const statusVerdict = (observed: Observation): Verdict =>
  observed.status === 'cancelled' ? 'ok' : 'bad';
const keyVerdict = (observed: Observation, sandbox: Sandbox): Verdict => {
  if (observed.modelKeyFound === null) {
    return 'bad';
  }
  return observed.modelKeyFound === (sandbox.modelKey === 'present') ? 'ok' : 'bad';
};
const evidenceVerdict = (observed: Observation): Verdict =>
  (observed.evidenceProblems?.length ?? 1) === 0 ? 'ok' : 'bad';
const leftoverVerdict = (observed: Observation): Verdict =>
  observed.leftoverSandboxes === 0 ? 'ok' : 'bad';

const verdicts: Record<SuiteCheckId, (observed: Observation, sandbox: Sandbox) => Verdict> = {
  passing: (observed) => resultsVerdict(observed, 0),
  failing: (observed) => resultsVerdict(observed, 2),
  mcp: (observed) => resultsVerdict(observed, 0),
  cancel: (observed) => statusVerdict(observed),
  'model-key': (observed, sandbox) => keyVerdict(observed, sandbox),
  evidence: (observed) => evidenceVerdict(observed),
  leftovers: (observed) => leftoverVerdict(observed),
};

export const verdictFor = (check: SuiteCheck, observed: Observation, sandbox: Sandbox): Verdict =>
  verdicts[check.id](observed, sandbox);

export const describeResultsExit = (exit: number | null, failure: string | null = null): string => {
  if (exit === null) {
    return 'not run';
  }
  if (exit === 0) {
    return 'checks passed (exit 0)';
  }
  if (exit === 2) {
    return 'checks failed (exit 2)';
  }
  if (exit === 3) {
    return 'incomplete (exit 3)';
  }
  return failure ?? `exit ${String(exit)}`;
};

export const describeStatus = (status: string | null): string => status ?? 'not observed';

export const describeKey = (found: boolean | null): string => {
  if (found === null) {
    return 'not observed';
  }
  return found ? 'present in the sandbox' : 'absent from the sandbox';
};

export const describeEvidence = (problems: readonly string[] | null): string => {
  if (problems === null) {
    return 'not checked';
  }
  return problems.length === 0 ? 'every file present' : problems.join('; ');
};

export const describeLeftovers = (count: number | null): string => {
  if (count === null) {
    return 'not checked';
  }
  return count === 0 ? 'none left running' : `${String(count)} left running`;
};

type KeyPresence = { readonly name: string; readonly present: boolean };

/** The plan text, built from names and presence only so no key value can be printed. */
export const planLines = (
  sandbox: Sandbox,
  checks: readonly SuiteCheck[],
  keys: readonly KeyPresence[],
): readonly string[] => [
  'Shared sandbox suite (issue #144 step 3)',
  `Sandbox        ${sandbox.name}`,
  `Model key      ${sandbox.modelKey} in the sandbox: ${sandbox.modelKeyReason}`,
  `Keys           ${keys.map((key) => `${key.name} (${key.present ? 'found' : 'missing'})`).join(', ')}`,
  'Checks',
  ...checks.map(
    (check) => `  ${check.label.padEnd(22)} ${(check.evalName ?? '').padEnd(24)} ${check.expected}`,
  ),
  'No network calls, no server and no model spend in plan mode.',
];

/** `unknown` ends a watch in the CLI too: stop waiting rather than poll out the timeout. */
export const isTerminalStatus = (status: string): boolean =>
  status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'unknown';

export const sleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
