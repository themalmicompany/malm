import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionActionSchema,
  controllerSavedGradeInvocationSchema,
  controllerSavedIdentity,
} from '@malm/eval-contracts';
import { controllerSavedKey } from '../../../results/controller-saved.ts';
import { runControllerSaved } from './main.ts';
import { runtimeHost } from '../runtime-host.fixture.ts';
import {
  model,
  nonce,
  pool,
  reviewerPlan,
  state,
  store,
  verifiedGrade,
} from './grading-host.fixture.ts';
import {
  captured,
  config,
  gradeId,
  queuedTrial,
  queuedTrialId,
  savedWork,
  scope,
  serialAction,
  sourceCheckpoint,
  unit,
} from './saved.fixture.ts';

/** Expected traces of runControllerSaved over the recording host. */
type SavedAction = typeof serialAction;
type Scope = typeof scope;

export const gradePath = `grades/${queuedTrialId}/${gradeId}.json`;
const gradeFile = { path: gradePath, bytes: 7, sha256: '7'.repeat(64) };
export const manifestFor = (claim: Scope, kind: 'grade' | 'judge') => ({
  ...claim,
  protocol: 'controller_saved_trial_v1',
  action: kind,
  source_checkpoint: sourceCheckpoint,
  source: captured,
  attempt: { ...captured.attempts[0], grade: gradePath },
  files: [...captured.files, gradeFile],
});
export const gradeScope = {
  ...scope,
  request_id: '10000000-0000-4000-8000-0000000000a1',
  action_revision: 2,
};
export const gradeAction = controllerExecutionActionSchema.parse({
  ...serialAction,
  scope: gradeScope,
});
export const automaticAction = controllerExecutionActionSchema.parse({
  ...serialAction,
  automatic_trial_id: queuedTrialId,
});
export const parallelAction = controllerExecutionActionSchema.parse({
  ...serialAction,
  resources: { ...serialAction.resources, concurrency: 4 },
});

export const siteOf = (own: SavedAction) => {
  const identity = controllerSavedIdentity(own);
  const root = `/controller/saved/${identity.id}`;
  return { scope: own.scope, unit: identity.unit, root, directory: `${root}/${queuedTrialId}` };
};
type Site = ReturnType<typeof siteOf>;
const tidy = (text: string, site: Site) =>
  text
    .replaceAll(`${site.directory}/runtime`, '<target>')
    .replaceAll(site.directory, '<dir>')
    .replaceAll(site.root, '<root>')
    .replaceAll(`${site.unit}-${sha256(Buffer.from(queuedTrialId)).slice(0, 32)}`, '<trial-unit>')
    .replaceAll(site.unit, '<unit>')
    .replaceAll(/(exit|requested|recovery)-[0-9a-f-]{36}/gu, '$1-<id>');
const line = (entry: unknown[]) =>
  entry
    .filter((part) => part !== null && part !== undefined)
    .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
    .join(' ');
/** The recorded trace, with this action's paths and units shortened. */
export const seen = (site = siteOf(serialAction)) =>
  state.trace.map((entry) => tidy(line(entry), site));

const invocationFor = (own: Scope, site: Site) =>
  controllerSavedGradeInvocationSchema.parse({
    protocol: 'controller_saved_grade_v1',
    scope: own,
    directory: `${site.directory}/runtime`,
    source_checkpoint: sourceCheckpoint,
    source: captured,
    baseline: null,
    revision: {
      trial_id: queuedTrialId,
      attempt: 1,
      grade_id: gradeId,
      created_at: queuedTrial.created_at,
    },
  });
export const gradeFingerprint = (own: Scope, site: Site) =>
  canonicalJson(toJsonValue(invocationFor(own, site))).hash;
/** The persisted fingerprint of a reviewed launch: its recipe must never change. */
export const reviewFingerprint = () =>
  canonicalJson(
    toJsonValue({
      invocation: invocationFor(scope, siteOf(serialAction)),
      reviewer: { operation: reviewerPlan.operation, intent: reviewerPlan.intent },
      model_nonce_sha256: sha256(Buffer.from(nonce)),
      model_base_url: model.base_url,
    }),
  ).hash;
export const intentFor = (own: Scope, invocation: string) => ({
  scope: own,
  artifact_sha256: serialAction.artifact_sha256,
  trial_id: queuedTrialId,
  grade_id: gradeId,
  invocation_sha256: invocation,
  unit,
});
const headOf = (kind: 'grade' | 'judge') => {
  const body = canonicalJson(toJsonValue(manifestFor(scope, kind)));
  return {
    ...scope,
    protocol: 'controller_saved_trial_head_v1',
    grade_id: gradeId,
    trial_id: queuedTrialId,
    attempt: 1,
    source_sha256: sourceCheckpoint.sha256,
    checkpoint: {
      key: controllerSavedKey(scope, queuedTrialId, 1, body.hash),
      sha256: body.hash,
      bytes: body.bytes.length,
    },
    ...verifiedGrade,
  };
};
export const verifiedFact = (site: Site, invocation: string) => ({
  ...intentFor(site.scope, invocation),
  unit: site.unit,
  head: headOf('grade'),
});

export const launched = { placement_requested: true, launch_requested: true, release_proof: null };
export const placed = { placement_requested: true, launch_requested: false, release_proof: null };
export const withTrial = (overrides: Record<string, unknown>, work: Record<string, unknown> = {}) =>
  savedWork({ trials: [{ ...queuedTrial, ...overrides }], ...work });
export const reviewed = () => {
  state.work = savedWork({ judging: true });
  state.facts.manifest = JSON.stringify(manifestFor(scope, 'judge'));
};
export const run = (
  action = serialAction,
  concurrency = 1,
  signal: AbortSignal = new AbortController().signal,
) => runControllerSaved({ config, pool, store }, action, { signal, concurrency });

export const mark = [
  'read-fact grade-verified.json',
  'read-fact grade-requested.json',
  'read-fact launch-requested.json',
];
export const sources = [
  `transfer ${String(sourceCheckpoint.bytes)} 1`,
  'read-metadata captures/source.json',
];
export const published = (kind: 'grade' | 'judge', own = scope) => {
  const body = canonicalJson(toJsonValue(manifestFor(own, kind)));
  return [
    'verify-observation {"staged":true} 3',
    `upload <target> ${gradePath}`,
    'verify-native 1 3',
    `transfer ${String(body.bytes.length * 2)} 2`,
    `put-checkpoint ${body.hash.slice(0, 8)}`,
  ];
};
export const finished = [`confirm <unit> ["<unit>"]`, 'finish <unit>'];
/** A private state tree for the trial, as an earlier attempt left it. */
export const spool = () => {
  runtimeHost().seed(siteOf(serialAction).root, 'directory', { mode: 0o750 });
  runtimeHost().seed(siteOf(serialAction).directory, 'directory', { mode: 0o750 });
};
