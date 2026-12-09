import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  mtestEvalConfigSchema,
  trialRecordSchema,
  type CheckFinding,
  type Grade,
  type JudgeEvidenceManifest,
} from '@malm/eval-contracts';
import { sha, storeOf } from './grading.fixture.ts';
import { verifyRetainedGrading } from './grading.ts';

const json = (value: object) => Buffer.from(canonicalJson(toJsonValue(value)).bytes);
const execution = randomUUID();
const harbor = randomUUID();
const reviewId = randomUUID();
const attemptId = randomUUID();
const trialId = 'scenario-0-coding-agent-0-repeat-1';
const directory = `judgments/${trialId}/${reviewId}/evidence`;
const checksPath = `judgments/${trialId}/executions/${harbor}/checks.json`;
const attemptPath = `judgments/${trialId}/${reviewId}/attempts/${attemptId}/attempt.json`;
const sourcePath = `${directory}/sources/source-0.json`;
const expectation = 'The agent wrote the result.';
const at = '2026-12-01T00:00:00.000Z';
const reviewer = {
  kind: 'codex',
  model: 'gpt-5.5',
  auth: { kind: 'api-key', key_env: 'FIXTURE_KEY' },
} as const;

type Citation = { source_id: string; pointer: string | null; line: number | null };

const world = () => {
  const config = mtestEvalConfigSchema.parse({
    name: 'Fixture evaluation',
    evaluation_id: 'retained-grading',
    company: {
      id: 'malm',
      name: 'Malm',
      logo_url: 'https://example.com/logo.svg',
      product: { id: 'fixture', name: 'Fixture' },
    },
    source: { kind: 'local', path: 'fixture' },
    interface: { kind: 'cli', command: 'fixture' },
    env: { FIXTURE_KEY: { kind: 'env', from_env: 'FIXTURE_KEY' } },
    agents: [reviewer],
    settings: { repetitions: 1, concurrency: 1 },
    scenarios: [
      {
        id: 'scenario-0',
        prompt: 'Write the result.',
        requirements: [
          { id: 'output', kind: 'file', path: '/workspace/result', expect: { exists: true } },
        ],
        expectations: [{ id: 'wrote', text: expectation }],
      },
    ],
  });
  const trial = trialRecordSchema.parse({
    trial_id: trialId,
    execution_id: execution,
    scenario_id: 'scenario-0',
    coding_agent_index: 0,
    repetition: 1,
    attempt: 1,
    status: 'completed',
    started_at: at,
    finished_at: at,
    harbor_trial_id: harbor,
  });
  const findings: CheckFinding[] = [
    {
      requirement_id: 'output',
      verdict: 'pass',
      observation: { exists: true },
      explanation: 'The file exists.',
      evidence: [{ path: sourcePath, pointer: '/result' }],
    },
  ];
  const extraSources: string[] = [];
  const receipts: Record<string, string> = {};
  const citations: Citation[] = [
    { source_id: 'source-0.json', pointer: '', line: null },
    { source_id: 'source-0.json', pointer: '/a~1b/1', line: null },
    { source_id: 'source-0.json', pointer: null, line: 5 },
  ];
  return {
    config,
    trial,
    directory,
    // The last line has no newline, so it still counts as line 5.
    source: '{\n  "a/b": [0, {"k": 1}],\n  "x~2": 1, "x~": 2,\n  "result": "ok"\n}',
    binary: false,
    // Extra snapshot sources (relative to the snapshot) and controller receipts (by name).
    extraSources,
    receipts,
    snapshot: { execution_id: execution, trial_id: trialId },
    frozen: {
      version: 1,
      task_execution_id: harbor,
      task_outcome: 'completed',
      checks: { requirements: config.scenarios[0]?.requirements ?? [], findings },
      limitations: [],
    },
    attempt: {
      version: 5,
      status: 'completed',
      task_execution_id: harbor,
      policy_version: 'independent-v1',
      judgment_id: reviewId,
      attempt_id: attemptId,
      execution_id: execution,
      trial_id: trialId,
      expectation_id: 'wrote',
      expectation,
      expectation_sha256: sha(Buffer.from(expectation)),
      prompt_sha256: 'a'.repeat(64),
      schema_sha256: 'b'.repeat(64),
      reviewer,
      runtime: { image_id: 'image', client_version: '1', rewardkit_version: '1' },
      selection: {
        source: 'default',
        position: 0,
        previous_attempt_id: null,
        fallback_reason: null,
        reasoning_effort: null,
      },
      concurrency: { configured: 1, effective: 1 },
      timeout_seconds: 60,
      created_at: at,
      started_at: at,
      finished_at: at,
      usage: {},
      raw_output: '{}',
      logs: 'done',
      judgment: {
        expectation_id: 'wrote',
        grade: 'passed',
        explanation: 'It wrote the result.',
        evidence: citations,
        limitations: [],
      },
    },
  };
};
type World = ReturnType<typeof world>;
type Sealed = {
  grade: Grade;
  files: Map<string, Buffer>;
  listing: { path: string; bytes: number; sha256: string }[];
};

const seal = (w: World): Sealed => {
  const files = new Map<string, Buffer>();
  const keep = (path: string, body: Buffer) => {
    files.set(path, body);
    return sha(body);
  };
  const body = Buffer.from(w.source);
  const source = `${w.directory}/sources/source-0.json`;
  keep(source, body);
  for (const [name, text] of Object.entries(w.receipts)) {
    keep(`${w.directory}/controller-observation/${name}.json`, Buffer.from(text));
  }
  for (const path of w.extraSources) {
    keep(`${w.directory}/${path}`, body);
  }
  const manifest: JudgeEvidenceManifest = {
    version: 2,
    ...w.snapshot,
    limitations: [],
    sources: [
      {
        source_id: 'source-0.json',
        original: { path: 'task/result.json' },
        role: 'artifact',
        status: 'available',
        path: 'sources/source-0.json',
        format: w.binary ? 'binary' : 'json',
        bytes: body.length,
        sha256: sha(body),
        original_sha256: sha(body),
        redacted: false,
      },
      ...w.extraSources.map((path) => ({
        source_id: path,
        original: { path },
        role: 'artifact' as const,
        status: 'available' as const,
        path,
        format: 'json' as const,
        bytes: body.length,
        sha256: sha(body),
        original_sha256: sha(body),
        redacted: false,
      })),
    ],
  };
  const evidence = keep(`${w.directory}/manifest.json`, json(manifest));
  const checks = keep(checksPath, json({ ...w.frozen, evidence_sha256: evidence }));
  const attempt = keep(attemptPath, json({ ...w.attempt, evidence_sha256: evidence }));
  const grade: Grade = {
    grade_id: randomUUID(),
    execution_id: execution,
    trial_id: trialId,
    created_at: at,
    grader: { name: 'independent-interface-checks', version: '1.0.0' },
    grading_policy: 'independent-v1',
    basis: {
      task_execution_id: harbor,
      task_outcome: 'completed',
      evidence: { path: w.directory, sha256: evidence },
      checks: { path: checksPath, sha256: checks },
    },
    checks: structuredClone(w.frozen.checks),
    reviews: [
      {
        expectation_id: 'wrote',
        expectation,
        explanation: 'It wrote the result.',
        supporting_interaction: null,
        evidence: [{ path: source, line: 2 }],
        grade: 'passed',
        attribution: 'independent_judge',
        judgment: {
          judgment_id: reviewId,
          attempt_id: attemptId,
          path: attemptPath,
          sha256: attempt,
        },
      },
    ],
    limitations: [],
  };
  const listing = [...files].map(([path, file]) => ({
    path,
    bytes: file.length,
    sha256: sha(file),
  }));
  return { grade, files, listing };
};

type Case = {
  edit?: (w: World) => void;
  tamper?: (sealed: Sealed, w: World) => void;
  budget?: number;
};
const verify = async ({ edit, tamper, budget }: Case) => {
  const w = world();
  edit?.(w);
  const sealed = seal(w);
  tamper?.(sealed, w);
  return verifyRetainedGrading({
    store: storeOf(sealed.files),
    bucket: 'bucket',
    prefix: 'retained',
    org_id: randomUUID(),
    manifest: {
      files: sealed.listing,
      config_sha256: 'c'.repeat(64),
      input_sha256: 'd'.repeat(64),
    },
    grade: sealed.grade,
    trial: w.trial,
    config: w.config,
    signal: AbortSignal.timeout(10_000),
    ...(budget === undefined ? {} : { citationBudget: { remaining: budget } }),
  });
};
const review = (grade: Grade) => {
  const [first] = grade.reviews;
  expect.assert(first?.judgment);
  return { review: first, judgment: first.judgment };
};
const basis = (grade: Grade) => {
  expect.assert(grade.basis);
  return grade.basis;
};
const first = <T>(items: T[]) => {
  const [item] = items;
  expect.assert(item);
  return item;
};
const cite = (w: World, index: number) => {
  const citation = w.attempt.judgment.evidence[index];
  expect.assert(citation);
  return citation;
};

test('retained grading that matches its frozen evidence verifies', async () => {
  await expect(verify({})).resolves.toBeUndefined();
});

test('a grade without frozen checks verifies only when every finding is an error', async () => {
  const unchecked = (failed: boolean): Case => ({
    edit: (w) => (first(w.config.scenarios).expectations = []),
    tamper: ({ grade }) => {
      grade.basis = {
        task_execution_id: harbor,
        task_outcome: 'completed',
        evidence: null,
        checks: null,
      };
      grade.reviews = [];
      grade.checks.findings = [
        failed
          ? {
              requirement_id: 'output',
              verdict: 'error',
              observation: null,
              explanation: 'Checks failed.',
              evidence: [],
              error: { code: 'CHECKS_FAILED', message: 'Checks failed.', hint: 'Retry.' },
            }
          : first(grade.checks.findings),
      ];
    },
  });
  await expect(verify(unchecked(true))).resolves.toBeUndefined();
  await expect(verify(unchecked(false))).rejects.toMatchObject({
    code: 'TRIAL_CHECKPOINT_GRADE_INVALID',
  });
});

const relocate = (path: string): Case => ({
  edit: (w) => {
    w.directory = path;
    first(w.config.scenarios).expectations = [];
    first(w.frozen.checks.findings).evidence = [{ path: `${path}/sources/source-0.json` }];
  },
  tamper: ({ grade }) => (grade.reviews = []),
});

test('an unreviewed grade may keep its snapshot under any judgment id', async () => {
  await expect(
    verify(relocate(`judgments/${trialId}/${randomUUID()}/evidence`)),
  ).resolves.toBeUndefined();
});

const bound = JSON.stringify({ config_sha256: 'c'.repeat(64), source_sha256: 'd'.repeat(64) });
const unbound = JSON.stringify({ config_sha256: 'e'.repeat(64), source_sha256: 'd'.repeat(64) });
// A scenario with a Linear observation whose frozen finding is the pre-release placeholder.
const observe = (receipts: Record<string, string>, extraSources: string[] = []): Case => ({
  edit: (w) => {
    const scenario = first(w.config.scenarios);
    const requirements = [
      ...(scenario.requirements ?? []),
      { id: 'protected-fields', kind: 'linear-observation' as const },
    ];
    scenario.requirements = requirements;
    w.frozen.checks.requirements = requirements;
    w.frozen.checks.findings.push({
      requirement_id: 'protected-fields',
      verdict: 'ungradable',
      observation: null,
      explanation: 'Graded after release.',
      evidence: [],
    });
    w.receipts = receipts;
    w.extraSources = extraSources;
  },
});

test.each<[string, Case]>([
  ['no receipts', observe({})],
  ['only one receipt', observe({ before: unbound })],
  ['a receipt that is not JSON', observe({ before: 'not json', after: unbound })],
  [
    'receipts shadowed by a task source',
    observe({ after: unbound }, ['controller-observation/before.json']),
  ],
  ['bound receipts that are not Linear receipts', observe({ before: bound, after: bound })],
])('an observation finding with %s keeps its frozen placeholder', async (_name, input) => {
  await expect(verify(input)).resolves.toBeUndefined();
});

test.each<[string, Case]>([
  ['a before receipt bound to another config', observe({ before: unbound, after: bound })],
  ['an after receipt bound to another config', observe({ before: bound, after: unbound })],
  [
    'a rewritten placeholder',
    {
      ...observe({}),
      tamper: ({ grade }) => {
        const placeholder = grade.checks.findings.at(-1);
        expect.assert(placeholder);
        placeholder.explanation = 'Rewritten.';
      },
    },
  ],
])('an observation finding with %s is invalid', async (_name, input) => {
  await expect(verify(input)).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_GRADE_INVALID' });
});

const big = 2 * 1024 ** 2;
test.each<[string, Case]>([
  ['an unknown scenario', { edit: (w) => (w.trial.scenario_id = 'scenario-9') }],
  ['a grade without basis', { tamper: ({ grade }) => delete grade.basis }],
  ['another execution', { tamper: ({ grade }) => (grade.execution_id = randomUUID()) }],
  [
    'another trial',
    { tamper: ({ grade }) => (grade.trial_id = 'scenario-0-coding-agent-0-repeat-2') },
  ],
  [
    'another task execution',
    { tamper: ({ grade }) => (basis(grade).task_execution_id = randomUUID()) },
  ],
  ['changed requirements', { tamper: ({ grade }) => (grade.checks.requirements = []) }],
  [
    'changed expectations',
    { tamper: ({ grade }) => (review(grade).review.expectation = 'Other.') },
  ],
  ['a snapshot outside its evidence directory', relocate(`judgments/${trialId}/${reviewId}/other`)],
  ['a snapshot below its evidence directory', relocate(`${directory}/more`)],
  ['a snapshot of another trial', relocate(`judgments/other/${reviewId}/evidence`)],
  ['a snapshot without a judgment id', relocate(`judgments/${trialId}/judgment/evidence`)],
  [
    'a changed evidence hash',
    {
      tamper: ({ grade }) => (basis(grade).evidence = { path: directory, sha256: 'a'.repeat(64) }),
    },
  ],
  ['a snapshot of another execution', { edit: (w) => (w.snapshot.execution_id = randomUUID()) }],
  [
    'a source missing from the checkpoint',
    { tamper: (s) => (s.listing = s.listing.filter((f) => f.path !== sourcePath)) },
  ],
  [
    'a source whose size differs from the checkpoint',
    {
      tamper: (s) =>
        (s.listing = s.listing.map((f) =>
          f.path === sourcePath ? { ...f, bytes: f.bytes + 1 } : f,
        )),
    },
  ],
  [
    'an oversized frozen file',
    {
      tamper: (s) =>
        (s.listing = s.listing.map((f) => (f.path === checksPath ? { ...f, bytes: big } : f))),
    },
  ],
  ['checks without evidence', { tamper: ({ grade }) => (basis(grade).evidence = null) }],
  [
    'checks without a task execution',
    {
      edit: (w) => (w.trial.harbor_trial_id = undefined),
      tamper: ({ grade }) => (basis(grade).task_execution_id = null),
    },
  ],
  [
    'checks at another path',
    {
      tamper: ({ grade }) =>
        (basis(grade).checks = { path: 'judgments/x/checks.json', sha256: 'a'.repeat(64) }),
    },
  ],
  ['a changed task outcome', { edit: (w) => (w.frozen.task_outcome = 'failed') }],
  [
    'an extra grade finding',
    { tamper: ({ grade }) => grade.checks.findings.push(...grade.checks.findings) },
  ],
  [
    'a rewritten finding',
    { tamper: ({ grade }) => (first(grade.checks.findings).explanation = 'Rewritten.') },
  ],
  [
    'evidence outside the snapshot',
    { edit: (w) => (first(w.frozen.checks.findings).evidence = [{ path: checksPath }]) },
  ],
  [
    'evidence missing from the checkpoint',
    {
      tamper: ({ grade }) =>
        (review(grade).review.evidence = [{ path: `${directory}/sources/other.json` }]),
    },
  ],
  [
    'a judgment at another path',
    { tamper: ({ grade }) => (review(grade).judgment.path = `${directory}/attempt.json`) },
  ],
  [
    'a changed attempt hash',
    { tamper: ({ grade }) => (review(grade).judgment.sha256 = 'a'.repeat(64)) },
  ],
  ['a changed review grade', { edit: (w) => (w.attempt.judgment.grade = 'failed') }],
  ['a changed expectation hash', { edit: (w) => (w.attempt.expectation_sha256 = 'a'.repeat(64)) }],
  ['an unknown citation source', { edit: (w) => (cite(w, 0).source_id = 'other.json') }],
  ['a line past the end', { edit: (w) => (cite(w, 2).line = 6) }],
  ['a pointer into a binary source', { edit: (w) => (w.binary = true) }],
  ['a pointer without a leading slash', { edit: (w) => (cite(w, 1).pointer = 'a') }],
  ['a pointer with a bad escape', { edit: (w) => (cite(w, 1).pointer = '/x~2') }],
  ['a pointer with a trailing escape', { edit: (w) => (cite(w, 1).pointer = '/x~') }],
  ['a pointer to a missing key', { edit: (w) => (cite(w, 1).pointer = '/missing') }],
  ['a pointer past an array', { edit: (w) => (cite(w, 1).pointer = '/a~1b/2') }],
  ['a non-numeric array index', { edit: (w) => (cite(w, 1).pointer = '/a~1b/01') }],
  ['a pointer into an invalid JSON source', { edit: (w) => (w.source = '{\n"result": \n') }],
  ['an exhausted citation budget', { budget: 2 }],
])('retained grading with %s is invalid', async (_name, input) => {
  await expect(verify(input)).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_GRADE_INVALID' });
});
