import { vi, type Mock } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { createObjectStore } from '@malm/object-storage';
import { openDatabase } from '../../../../database/connection.ts';
import { runtimeHost } from '../runtime-host.fixture.ts';
import { captured, config, gradeId, scope, unit } from './saved.fixture.ts';
import {
  traceListSchema,
  traceObjectSchema,
  traceTextSchema,
} from './grading-host.fixture.schema.ts';

/**
 * A recording host for runControllerSaved: every collaborator appends one trace entry, so a
 * scenario pins the order of every durable write, launch grant, recovery step and evidence upload.
 */
type Call = (...args: unknown[]) => unknown;
type Facts = { manifest?: string; noOutput?: boolean; retained?: unknown; [file: string]: unknown };
export const state: {
  trace: unknown[][];
  queue: unknown[];
  work: unknown;
  facts: Facts;
  lost: boolean;
} = { trace: [], queue: [], work: undefined, facts: {}, lost: false };

const mock = () => vi.fn<Call>();
export const host = {
  pinned: mock(),
  readWork: mock(),
  proof: mock(),
  readFact: mock(),
  saveFact: mock(),
  stage: mock(),
  readMetadata: mock(),
  upload: mock(),
  transfer: mock(),
  recoverTransfer: mock(),
  grantGrade: mock(),
  commit: mock(),
  recoverGrade: mock(),
  close: mock(),
  finish: mock(),
  resume: mock(),
  observation: mock(),
  verifyObservation: mock(),
  child: mock(),
  verifyNative: mock(),
  credential: mock(),
  plan: mock(),
  copyPlan: mock(),
  removePlan: mock(),
  place: mock(),
  stopReviewer: mock(),
  releaseReviewer: mock(),
  capture: mock(),
  recoverUnstarted: mock(),
  grantLaunch: mock(),
  markReviewer: mock(),
  markAction: mock(),
  renew: mock(),
  ownerRead: mock(),
  delay: mock(),
  openFile: mock(),
};

export const pool = openDatabase(config.CONTROLLER_DATABASE_URL);
export const store = createObjectStore({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  accessKeyId: config.S3_ACCESS_KEY_ID,
  secretAccessKey: config.S3_SECRET_ACCESS_KEY,
});

const field = (value: unknown, key: string) => traceObjectSchema.safeParse(value).data?.[key];
const count = (value: unknown) => traceListSchema.safeParse(value).data?.length ?? null;
const eight = (value: unknown) => traceTextSchema.safeParse(value).data?.slice(0, 8) ?? null;
const leaf = (path: unknown) => String(path).split('/').pop() ?? '';
const at =
  (...indexes: number[]) =>
  (args: unknown[]) =>
    indexes.map((index) => args[index]);

export const verifiedGrade = { grade_sha256: '9'.repeat(64), verdict: 'passed' };
export const nonce = 'n'.repeat(43);
export const model = { network: { egress: [] }, nonce, base_url: 'http://gateway' };
export const reviewerPlan = {
  operation: { scope, context_id: gradeId, environment: { namespace: 'malm-x' } },
  intent: { pod_name: 'trial-a' },
  identity: { name: 'trial-a', node_name: 'node-1' },
};
const stopProof = {
  kind: 'pod',
  protocol: 'controller_child_pod_v1',
  unit,
  pods: [],
  node_runtime_absent: true,
  workspace_absent: true,
  observed_at: '2026-12-08T00:00:00.000Z',
};

type Show = (args: unknown[]) => unknown[];
type Answer = (args: unknown[]) => unknown;
/** Each collaborator: its trace entry and what it answers. */
const wiring: [Mock<Call>, string, Show, Answer][] = [];
const wire = (fn: Mock<Call>, name: string, behavior: { show: Show; answer?: Answer }) =>
  wiring.push([fn, name, behavior.show, behavior.answer ?? (() => undefined)]);

const childExit = (args: unknown[]) => {
  if (state.facts.manifest !== undefined && !state.facts.noOutput) {
    runtimeHost().seed(`${String(field(args[1], 'directory'))}/saved-grading.json`, 'file', {
      body: Buffer.from(state.facts.manifest),
    });
  }
  return { code: 0, stdout: '{}', stderr: '' };
};
const childShow = (args: unknown[]) => {
  const input = field(args[1], 'invocation');
  return [
    field(args[1], 'directory'),
    field(args[1], 'entry'),
    field(args[1], 'unit'),
    field(field(args[1], 'reviewer'), 'name'),
    args[2] instanceof AbortSignal && args[2].aborted,
    field(input, 'protocol'),
    field(input, 'model_nonce') ? 'nonce' : null,
    field(field(input, 'recovery'), 'status'),
  ];
};

wire(host.readWork, 'read-work', {
  show: (args) => (args[2] ? ['automatic'] : []),
  answer: () => (state.queue.length ? state.queue.shift() : state.work),
});
wire(host.proof, 'confirm', {
  show: (args) => args.slice(1),
  answer: (args) => ({ ...stopProof, unit: args[1] }),
});
wire(host.readFact, 'read-fact', {
  show: (args) => [leaf(args[0])],
  answer: (args) => state.facts[leaf(args[0])] ?? null,
});
wire(host.saveFact, 'save-fact', {
  show: (args) => [
    leaf(args[0]),
    field(args[1], 'invocation_sha256') ?? field(args[1], 'directory'),
    field(args[1], 'head') ? 'head' : null,
  ],
});
wire(host.stage, 'stage', {
  show: (args) => [
    field(args[1], 'directory'),
    count(field(args[1], 'files')),
    field(field(args[1], 'authorization'), 'kind'),
  ],
  answer: (args) => {
    runtimeHost().seed(String(field(args[1], 'directory')), 'directory', { mode: 0o700 });
  },
});
wire(host.readMetadata, 'read-metadata', {
  show: (args) => [field(args[2], 'key')],
  answer: () => captured,
});
wire(host.upload, 'upload', {
  show: (args) => [
    field(args[1], 'directory'),
    field(field(args[1], 'file'), 'path'),
    field(args[1], 'staging'),
  ],
});
wire(host.transfer, 'transfer', {
  show: (args) => [field(args[2], 'bytes'), field(args[2], 'operations')],
});
wire(host.recoverTransfer, 'recover-transfer', {
  show: (args) => [
    eight(field(args[2], 'invocation')),
    field(args[2], 'bytes'),
    field(args[2], 'operations'),
  ],
});
wire(host.grantGrade, 'grant-grade', {
  show: (args) => [field(args[1], 'trial'), args[2]],
  answer: () => true,
});
wire(host.commit, 'commit', { show: (args) => [eight(field(args[2], 'grade_sha256'))] });
wire(host.recoverGrade, 'recover-grade', {
  show: (args) => [
    eight(field(field(args[2], 'head'), 'grade_sha256')),
    eight(field(args[2], 'invocation')),
  ],
});
wire(host.close, 'close', { show: (args) => [field(args[1], 'trial'), args[2]] });
wire(host.finish, 'finish', {
  show: (args) => [field(field(args[2], 'host'), 'unit'), field(args[1], 'trial')],
});
wire(host.resume, 'resume', {
  show: (args) => [field(field(args[2], 'host'), 'unit'), field(args[1], 'trial')],
});
wire(host.observation, 'stage-observation', {
  show: (args) => [field(args[0], 'target'), field(field(args[0], 'trial'), 'trial_id')],
  answer: () => ({ staged: true }),
});
wire(host.verifyObservation, 'verify-observation', { show: (args) => [args[0], count(args[1])] });
wire(host.child, 'child', { show: childShow, answer: childExit });
wire(host.verifyNative, 'verify-native', {
  show: ([input]) => [
    count(field(field(input, 'row'), 'selected_trials')),
    count(field(field(input, 'manifest'), 'files')),
  ],
  answer: () => ({ outcomes: [verifiedGrade] }),
});
wire(host.credential, 'model-credential', {
  show: ([request]) => [
    field(field(request, 'owner'), 'purpose'),
    field(request, 'directory'),
    field(request, 'existingOnly'),
  ],
  answer: () => model,
});
wire(host.plan, 'plan-reviewer', {
  show: ([, trial, request]) => [
    field(trial, 'context_id'),
    field(request, 'directory'),
    field(request, 'agent'),
  ],
  answer: () => reviewerPlan,
});
wire(host.copyPlan, 'copy-plan', {
  show: ([secret]) => [field(secret, 'analysisId')],
});
wire(host.removePlan, 'remove-plan', {
  show: ([secret]) => [field(secret, 'analysisId')],
});
wire(host.place, 'place-reviewer', {
  show: (args) => [field(field(args[1], 'trial'), 'trial_id')],
  answer: () => ({ identity: reviewerPlan.identity }),
});
wire(host.stopReviewer, 'stop-reviewer', { show: (args) => [field(args[1], 'trial')] });
wire(host.releaseReviewer, 'release-reviewer', { show: at(1) });
wire(host.capture, 'capture-reviewer', { show: at(2), answer: () => ({ captured: true }) });
wire(host.recoverUnstarted, 'recover-unstarted', {
  show: (args) => [field(args[1], 'trial')],
});
wire(host.grantLaunch, 'grant-launch', { show: at(2), answer: () => true });
wire(host.markReviewer, 'mark-reviewer-uncertain', { show: at(2) });
wire(host.markAction, 'mark-action-uncertain', { show: () => [] });
wire(host.renew, 'renew', { show: () => [], answer: () => !state.lost });
wire(host.ownerRead, 'owner-read', { show: at(1), answer: () => state.facts.retained });
wire(host.openFile, 'open-output', {
  show: at(2),
  answer: () => ({
    readFile: () => Promise.resolve(state.facts.manifest),
    close: () => Promise.resolve(),
  }),
});

/** The lease renewal timer: it never fires unless the scenario lost its lease. */
const leaseDelay = (_ms: unknown, _value: unknown, options: unknown) =>
  new Promise<void>((resolve, reject) => {
    const signal = field(options, 'signal');
    if (state.lost) {
      resolve();
    } else if (signal instanceof AbortSignal) {
      signal.addEventListener('abort', () => {
        reject(new Error('aborted'));
      });
    }
  });

/** Reset the recording host before each scenario: a reviewed release over an empty state tree. */
export const resetHost = (work: unknown) => {
  vi.resetAllMocks();
  state.trace.length = 0;
  Object.assign(state, { queue: [], work, facts: {}, lost: false });
  runtimeHost().reset();
  runtimeHost().seed('/controller', 'directory', { mode: 0o750 });
  runtimeHost().seed('/controller/saved', 'directory', { mode: 0o750 });
  host.pinned.mockResolvedValue({
    runtime: config,
    manifest: { files: { 'dist/controller-grade.js': {}, 'dist/controller-judge.js': {} } },
  });
  for (const [fn, name, show, answer] of wiring) {
    fn.mockImplementation((...args: unknown[]) => {
      state.trace.push([name, ...show(args)]);
      return Promise.resolve(answer(args));
    });
  }
  host.delay.mockImplementation(leaseDelay);
  vi.spyOn(store, 'putJson').mockImplementation((reference, value) => {
    const encoded = canonicalJson(toJsonValue(value));
    state.trace.push(['put-checkpoint', eight(encoded.hash)]);
    return Promise.resolve({ ...reference, sha256: encoded.hash, bytes: encoded.bytes.length });
  });
};
