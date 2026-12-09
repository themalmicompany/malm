import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  mtestEvalConfigSchema,
  trialRecordSchema,
  type CheckFinding,
  type Grade,
  type JudgeEvidenceManifest,
} from '@malm/eval-contracts';
import { sha, storeOf } from './grading-store.fixture.ts';
import { verifyRetainedGrading } from './grading.ts';

const json = (value: object) => Buffer.from(canonicalJson(toJsonValue(value)).bytes);
export const org = randomUUID();
export const execution = randomUUID();
export const harbor = randomUUID();
export const reviewId = randomUUID();
const attemptId = randomUUID();
export const trialId = 'scenario-0-coding-agent-0-repeat-1';
export const directory = `judgments/${trialId}/${reviewId}/evidence`;
export const checksPath = `judgments/${trialId}/executions/${harbor}/checks.json`;
const attemptPath = `judgments/${trialId}/${reviewId}/attempts/${attemptId}/attempt.json`;
export const sourcePath = `${directory}/sources/source-0.json`;
const expectation = 'The agent wrote the result.';
const at = '2026-12-01T00:00:00.000Z';
const reviewer = {
  kind: 'codex',
  model: 'gpt-5.5',
  auth: { kind: 'api-key', key_env: 'FIXTURE_KEY' },
} as const;

type Citation = { source_id: string; pointer: string | null; line: number | null };

const fixtureConfig = () =>
  mtestEvalConfigSchema.parse({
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

const reviewAttempt = (citations: Citation[]) => ({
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
});

const world = () => {
  const config = fixtureConfig();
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
    attempt: reviewAttempt(citations),
  };
};
export type World = ReturnType<typeof world>;
export type Sealed = {
  grade: Grade;
  files: Map<string, Buffer>;
  listing: { path: string; bytes: number; sha256: string }[];
};

const snapshotManifest = (w: World, body: Buffer): JudgeEvidenceManifest => ({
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
});

const gradeOf = (
  w: World,
  hashes: { evidence: string; checks: string; attempt: string; source: string },
): Grade => ({
  grade_id: randomUUID(),
  execution_id: execution,
  trial_id: trialId,
  created_at: at,
  grader: { name: 'independent-interface-checks', version: '1.0.0' },
  grading_policy: 'independent-v1',
  basis: {
    task_execution_id: harbor,
    task_outcome: 'completed',
    evidence: { path: w.directory, sha256: hashes.evidence },
    checks: { path: checksPath, sha256: hashes.checks },
  },
  checks: structuredClone(w.frozen.checks),
  reviews: [
    {
      expectation_id: 'wrote',
      expectation,
      explanation: 'It wrote the result.',
      supporting_interaction: null,
      evidence: [{ path: hashes.source, line: 2 }],
      grade: 'passed',
      attribution: 'independent_judge',
      judgment: {
        judgment_id: reviewId,
        attempt_id: attemptId,
        path: attemptPath,
        sha256: hashes.attempt,
      },
    },
  ],
  limitations: [],
});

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
  const manifest = snapshotManifest(w, body);
  const evidence = keep(`${w.directory}/manifest.json`, json(manifest));
  const checks = keep(checksPath, json({ ...w.frozen, evidence_sha256: evidence }));
  const attempt = keep(attemptPath, json({ ...w.attempt, evidence_sha256: evidence }));
  const grade = gradeOf(w, { evidence, checks, attempt, source });
  const listing = [...files].map(([path, file]) => ({
    path,
    bytes: file.length,
    sha256: sha(file),
  }));
  return { grade, files, listing };
};

export type Case = {
  edit?: (w: World) => void;
  tamper?: (sealed: Sealed, w: World) => void;
  budget?: number;
};
export const verify = async ({ edit, tamper, budget }: Case) => {
  const w = world();
  edit?.(w);
  const sealed = seal(w);
  tamper?.(sealed, w);
  return verifyRetainedGrading({
    store: storeOf(sealed.files),
    bucket: 'bucket',
    prefix: 'retained',
    org_id: org,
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
export const review = (grade: Grade) => {
  const [first] = grade.reviews;
  expect.assert(first?.judgment);
  return { review: first, judgment: first.judgment };
};
export const basis = (grade: Grade) => {
  expect.assert(grade.basis);
  return grade.basis;
};
export const first = <T>(items: T[]) => {
  const [item] = items;
  expect.assert(item);
  return item;
};
export const cite = (w: World, index: number) => {
  const citation = w.attempt.judgment.evidence[index];
  expect.assert(citation);
  return citation;
};
