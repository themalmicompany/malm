import { Readable } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import type { z } from 'zod';
import { ApiError, canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import {
  evaluationTraceArtifactSchema,
  publishReportSchema,
  workerCheckpointSchema,
  type EvaluationResultsArtifact,
} from '@malm/eval-contracts';
import { reviewedReportFiles } from '../../../apps/api/src/evals/publication/content.ts';
import { createObjectStore } from '../../../packages/object-storage/src/objects.ts';
import { resultsArtifact, trialId } from './results.fixture.ts';

const org = '20000000-0000-4000-8000-000000000001';
const evaluation = '20000000-0000-4000-8000-000000000002';
const execution = '20000000-0000-4000-8000-000000000003';
const other = '20000000-0000-4000-8000-000000000009';
const bucket = 'evidence';
const tracePath = 'traces/trial-1.json';
const secondTrial = trialId.replace(/1$/u, '2');
const hash = (bytes: Buffer) => sha256(bytes);
const stores: ReturnType<typeof createObjectStore>[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

type Approval = z.infer<typeof publishReportSchema>;
type Attempt = z.input<typeof workerCheckpointSchema>['attempts'][number];
/** One reviewed report: what the checkpoint holds and what the reviewer approved. */
type Draft = {
  prefix: string;
  checked: boolean;
  attempts: Attempt[];
  results: EvaluationResultsArtifact;
  projection: EvaluationResultsArtifact;
  trace: Record<string, unknown> | undefined;
  report: string;
  secrets: string[];
};
type Case = {
  name: string;
  draft?: (draft: Draft) => void;
  approval?: (approval: Approval) => Approval;
  sourceKey?: string;
};

const attempt = (trial: string, number = 1): Attempt => ({
  trial_id: trial,
  attempt: number,
  status: 'completed',
  record: `trials/${trial}/attempts/${String(number)}/trial.json`,
  grade: null,
});
const withTrace = (results: EvaluationResultsArtifact): EvaluationResultsArtifact => ({
  ...results,
  execution: {
    ...results.execution,
    trials: results.execution.trials.map((trial) => ({
      ...trial,
      trace: { status: 'available', path: tracePath },
    })),
  },
});
const baseDraft = (): Draft => ({
  prefix: `orgs/${org}/evaluations/${evaluation}/executions/${execution}`,
  checked: true,
  attempts: [attempt(trialId)],
  results: withTrace(resultsArtifact(evaluation, execution)),
  projection: withTrace(resultsArtifact(evaluation, execution)),
  trace: {
    schema_version: '0.2.0',
    generated_at: '2026-11-26T00:00:00.000Z',
    evaluation_id: evaluation,
    execution_id: execution,
    trial_id: trialId,
    attempt: 1,
    scenario_id: 'scenario-0',
    environment: null,
    steps: [],
    truncated: false,
  },
  report: '<!doctype html><title>Inventory results</title><p>All checks passed.</p>',
  secrets: [],
});

/** Build the checkpoint, objects and approval the draft describes, all hash-consistent. */
const build = (draft: Draft) => {
  const prefix = `orgs/${org}/evaluations/${evaluation}/executions/${execution}`;
  const bodies = [
    { name: 'results.json', body: Buffer.from(JSON.stringify(draft.results)) },
    { name: 'report.html', body: Buffer.from(draft.report) },
    ...(draft.trace
      ? [
          {
            name: tracePath,
            body: Buffer.from(JSON.stringify(evaluationTraceArtifactSchema.parse(draft.trace))),
          },
        ]
      : []),
  ];
  const files = bodies.map(({ name, body }) => ({
    name,
    path: `results/revisions/r1/${name}`,
    bytes: body.length,
    sha256: hash(body),
  }));
  const manifest = workerCheckpointSchema.parse({
    schema_version: 1,
    org_id: org,
    evaluation_id: evaluation,
    worker_id: org,
    execution_id: execution,
    request_id: org,
    owner_epoch: 1,
    action_revision: 1,
    sequence: 1,
    status: 'completed',
    config_sha256: 'a'.repeat(64),
    input_sha256: 'b'.repeat(64),
    preparation_sha256: 'c'.repeat(64),
    release_hash: 'd'.repeat(64),
    ...(draft.checked ? { redaction_checked: true } : {}),
    attempts: draft.attempts,
    files: [
      { path: 'execution.json', bytes: 2, sha256: hash(Buffer.from('{}')) },
      ...files.map(({ path, bytes, sha256: digest }) => ({ path, bytes, sha256: digest })),
      ...draft.attempts.map(({ record }) => ({
        path: record,
        bytes: 2,
        sha256: hash(Buffer.from('{}')),
      })),
    ],
  });
  const manifestBytes = Buffer.from(canonicalJson(toJsonValue(manifest)).bytes);
  const manifestSha = hash(manifestBytes);
  const source = {
    key: `${prefix}/checkpoints/${manifestSha}/manifest.json`,
    bytes: manifestBytes.length,
    sha256: manifestSha,
  };
  const objects = new Map(bodies.map(({ body }) => [`${prefix}/objects/${hash(body)}`, body]));
  objects.set(source.key, manifestBytes);
  const projection = {
    title: 'Inventory evaluation',
    summary: 'Reviewed.',
    results: draft.projection,
  };
  const approval = publishReportSchema.parse({
    request_id: org,
    expected_publication_request_id: null,
    public_slug: 'inventory-report',
    source_sha256: manifestSha,
    approved_content_sha256: canonicalJson(toJsonValue({ projection, files })).hash,
    is_reviewed: true,
    projection,
    files,
  });
  return { objects, source, approval, bodies };
};

const review = (testCase: Case) => {
  const draft = baseDraft();
  testCase.draft?.(draft);
  const built = build(draft);
  const source = testCase.sourceKey ? { ...built.source, key: testCase.sourceKey } : built.source;
  built.objects.set(source.key, built.objects.get(built.source.key) ?? Buffer.alloc(0));
  const store = createObjectStore({
    endpoint: 'https://storage.invalid',
    region: 'fixture',
    accessKeyId: 'fixture',
    secretAccessKey: 'fixture',
  });
  stores.push(store);
  vi.spyOn(store, 'readVerified').mockImplementation((reference) => {
    const bytes = built.objects.get(reference.key);
    expect.assert(bytes);
    expect({ bucket: reference.bucket, bytes: bytes.length, sha256: hash(bytes) }).toStrictEqual({
      bucket,
      bytes: reference.bytes,
      sha256: reference.sha256,
    });
    return Promise.resolve(Readable.from([bytes]));
  });
  const approval = testCase.approval ? testCase.approval(built.approval) : built.approval;
  return {
    result: reviewedReportFiles(store, {
      bucket,
      prefix: draft.prefix,
      source,
      approval,
      secrets: draft.secrets,
    }),
    bodies: built.bodies,
  };
};

const unsafe = (error: unknown) => error instanceof ApiError && error.code === 'PUBLICATION_UNSAFE';
const renameTrials = (draft: Draft, trials: { trial_id: string; attempt: number }[]) => {
  for (const key of ['results', 'projection'] as const) {
    const [first] = draft[key].execution.trials;
    expect.assert(first);
    draft[key] = {
      ...draft[key],
      execution: {
        ...draft[key].execution,
        trials: trials.map((trial) => ({ ...first, ...trial })),
      },
    };
  }
};

test('a reviewed report returns exactly its approved files', async () => {
  const { result, bodies } = review({ name: 'valid' });
  await expect(result).resolves.toStrictEqual(bodies);
});

const denied: Case[] = [
  {
    name: 'a checkpoint read for another execution prefix',
    draft: (draft) => {
      draft.prefix = `orgs/${org}/evaluations/${evaluation}/executions/${other}`;
    },
  },
  {
    name: 'a checkpoint that differs from the approved source',
    approval: (approval) => ({ ...approval, source_sha256: 'e'.repeat(64) }),
  },
  {
    name: 'a source key outside the checkpoint path',
    sourceKey: `orgs/${org}/evaluations/${evaluation}/executions/${execution}/other/manifest.json`,
  },
  {
    name: 'a checkpoint without the redaction check',
    draft: (draft) => {
      draft.checked = false;
    },
  },
  {
    name: 'a file outside the results revisions',
    approval: (approval) => ({
      ...approval,
      files: approval.files.map((file) => ({ ...file, path: `results/${file.name}` })),
    }),
  },
  {
    name: 'a file name that differs from its path',
    approval: (approval) => ({
      ...approval,
      files: approval.files.map((file) =>
        file.name === 'report.html' ? { ...file, name: 'traces/renamed.json' } : file,
      ),
    }),
  },
  {
    name: 'a file missing from the checkpoint inventory',
    approval: (approval) => ({
      ...approval,
      files: approval.files.map((file) => ({ ...file, bytes: file.bytes + 1 })),
    }),
  },
  {
    name: 'a report body carrying a known secret',
    draft: (draft) => {
      draft.secrets = ['All checks passed.'];
    },
  },
  {
    name: 'results that differ from the approved projection',
    draft: (draft) => {
      draft.projection = { ...draft.projection, generated_at: '2026-11-27T00:00:00.000Z' };
    },
  },
  {
    name: 'results with fewer trials than captured attempts',
    draft: (draft) => {
      draft.attempts = [attempt(trialId), attempt(secondTrial)];
    },
  },
  {
    name: 'results that repeat one trial',
    draft: (draft) => {
      draft.attempts = [attempt(trialId), attempt(secondTrial)];
      renameTrials(draft, [
        { trial_id: trialId, attempt: 1 },
        { trial_id: trialId, attempt: 1 },
      ]);
    },
  },
  {
    name: 'results that list a captured trial twice',
    draft: (draft) => {
      draft.attempts = [attempt(trialId), attempt(secondTrial)];
      renameTrials(draft, [
        { trial_id: trialId, attempt: 1 },
        { trial_id: trialId, attempt: 1 },
        { trial_id: secondTrial, attempt: 1 },
      ]);
    },
  },
  {
    name: 'a result trial with no captured attempt',
    draft: (draft) => {
      renameTrials(draft, [{ trial_id: trialId, attempt: 2 }]);
    },
  },
  {
    name: 'results for another execution',
    draft: (draft) => {
      for (const key of ['results', 'projection'] as const) {
        draft[key] = { ...draft[key], execution: { ...draft[key].execution, execution_id: other } };
      }
    },
  },
  {
    name: 'results for another evaluation',
    draft: (draft) => {
      for (const key of ['results', 'projection'] as const) {
        draft[key] = { ...draft[key], evaluation_id: other };
      }
    },
  },
  {
    name: 'a trace for another execution',
    draft: (draft) => {
      draft.trace = { ...draft.trace, execution_id: other };
    },
  },
  {
    name: 'a trace for another evaluation',
    draft: (draft) => {
      draft.trace = { ...draft.trace, evaluation_id: other };
    },
  },
  {
    name: 'a trace no approved trial points to',
    draft: (draft) => {
      draft.trace = { ...draft.trace, attempt: 2 };
    },
  },
  {
    name: 'an approval without results.json',
    approval: (approval) => ({
      ...approval,
      files: approval.files.filter((file) => file.name !== 'results.json'),
    }),
  },
  {
    name: 'an available trace the approval leaves out',
    approval: (approval) => ({
      ...approval,
      files: approval.files.filter((file) => file.name !== tracePath),
    }),
  },
  {
    name: 'a projection carrying a known secret',
    draft: (draft) => {
      draft.secrets = ['Inventory evaluation'];
    },
  },
];

test.each(denied)('refuses $name', async (testCase) => {
  await expect(review(testCase).result).rejects.toSatisfy(unsafe);
});
