import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { z } from 'zod';
import { ApiError, canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import {
  analysisInputLimits,
  controllerActionClaimSchema,
  controllerResultEntrySchema,
  controllerResultPageSchema,
  controllerSavedTrialCheckpointSchema,
  controllerTrialCheckpointSchema,
} from '@malm/eval-contracts';
import { previewAnalysis } from '../../../apps/api/src/evals/analysis/admission.ts';
import {
  analysisPreparationMessage,
  selectAnalysisInventory,
} from '../../../apps/api/src/evals/analysis/selection.ts';
import {
  readyAnalysisSelection,
  type ReadyAnalysisRow,
} from '../../../apps/api/src/evals/analysis/ready.ts';
import {
  analysisReadySourceCheckpointSchema,
  analysisSourceCheckpointSchema,
} from '../../../apps/api/src/evals/analysis/analysis.schema.ts';
import { capturePrefix } from '../../../apps/api/src/evals/execution-workers/evidence/allocation.ts';
import { controllerSavedKey } from '../../../apps/api/src/evals/results/controller-saved.ts';
import { controllerReportKey } from '../../../apps/api/src/evals/executions/controller/actions/report.ts';
import {
  trialCaptureKey,
  trialCapturePrefix,
} from '../../../apps/api/src/evals/executions/controller/capture/verify.ts';
import { analysisFixture, readySourceAround } from './analysis.fixture.ts';

const storeFor = (bodies: Map<string, Uint8Array>) => ({
  readVerified: (reference: { sha256: string }) => {
    const body = bodies.get(reference.sha256);
    if (!body) {
      throw new Error('Unexpected metadata read.');
    }
    return Promise.resolve(Readable.from([Buffer.from(body)]));
  },
  writeStaging: vi.fn(),
  verify: vi.fn(),
  seal: vi.fn(),
  deleteStaging: vi.fn(),
  putJson: vi.fn(),
  readJson: vi.fn(),
  close: vi.fn(),
});

type Fixture = Awaited<ReturnType<typeof analysisFixture>>;
const readPage = (fixture: Fixture) =>
  controllerResultPageSchema.parse(parseJson(Buffer.from(fixture.page.bytes).toString('utf8')));
const sourceAround = (
  fixture: Fixture,
  page: z.infer<typeof controllerResultPageSchema>,
  mutateManifest?: (manifest: Fixture['source']['manifest']) => void,
) => {
  const encodedPage = canonicalJson(toJsonValue(controllerResultPageSchema.parse(page)));
  const manifest = structuredClone(fixture.source.manifest);
  mutateManifest?.(manifest);
  manifest.result_pages = {
    key: controllerReportKey(manifest, encodedPage.hash, 'page'),
    bytes: encodedPage.bytes.length,
    sha256: encodedPage.hash,
  };
  const encodedManifest = canonicalJson(toJsonValue(manifest));
  return {
    page: encodedPage,
    source: analysisSourceCheckpointSchema.parse({
      config: fixture.source.config,
      manifest,
      checkpoint: {
        key: 'fixture/parent',
        bytes: encodedManifest.bytes.length,
        sha256: encodedManifest.hash,
      },
    }),
  };
};

/** Rebuild the fixture's page, parent and source around one changed native capture. */
const withNative = (
  fixture: Fixture,
  mutate: (native: z.infer<typeof controllerTrialCheckpointSchema>) => void,
) => {
  const native = controllerTrialCheckpointSchema.parse(
    parseJson(Buffer.from(fixture.native.bytes).toString('utf8')),
  );
  mutate(native);
  const encodedNative = canonicalJson(toJsonValue(native));
  const page = readPage(fixture);
  const entry = page.entries[0];
  if (!entry) {
    throw new Error('Fixture page entry missing.');
  }
  entry.checkpoint = {
    key: trialCaptureKey(native, encodedNative.hash),
    bytes: encodedNative.bytes.length,
    sha256: encodedNative.hash,
  };
  return {
    native: encodedNative,
    ...sourceAround(fixture, page),
  };
};

const withPage = (
  fixture: Fixture,
  mutate: (page: z.infer<typeof controllerResultPageSchema>) => void,
  mutateManifest?: (manifest: Fixture['source']['manifest']) => void,
) => {
  const page = readPage(fixture);
  mutate(page);
  return sourceAround(fixture, page, mutateManifest);
};

const orderByCodePoint = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

const unavailableEntry = (ordinal: number, attempt: number) =>
  controllerResultEntrySchema.parse({
    trial_id: `unavailable-${String(ordinal)}`,
    scenario_id: 'scenario-0',
    coding_agent_index: 0,
    repetition: 1,
    attempt,
    ordinal,
    status: 'failed',
    task_may_have_started: false,
    checkpoint: null,
  });

test('preview and staging select the same ordered inventory without mutating storage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-inventory-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    const store = storeFor(
      new Map([
        [fixture.page.hash, fixture.page.bytes],
        [fixture.native.hash, fixture.native.bytes],
      ]),
    );
    const signal = new AbortController().signal;
    const preview = await selectAnalysisInventory(store, 'fixture', fixture.source, signal);
    const grant = vi.fn(() => Promise.resolve());
    const staging = await selectAnalysisInventory(store, 'fixture', fixture.source, signal, grant);
    expect(staging).toStrictEqual(preview);
    expect(grant).toHaveBeenCalled();
    expect(store.writeStaging.mock.calls).toStrictEqual([]);
    expect(store.putJson.mock.calls).toStrictEqual([]);
    expect(store.verify.mock.calls).toStrictEqual([]);
    expect(store.seal.mock.calls).toStrictEqual([]);
    expect(store.readJson.mock.calls).toStrictEqual([]);
    const digest = canonicalJson(
      toJsonValue({
        trials: preview.trials.map((trial) => ({
          trial_id: trial.entry.trial_id,
          attempt: trial.entry.attempt,
          checkpoint_sha256: trial.entry.checkpoint?.sha256 ?? null,
          grading_checkpoint_sha256: trial.entry.grading_revision?.checkpoint.sha256 ?? null,
          files: trial.files.map((file) => ({
            path: file.path,
            bytes: file.bytes,
            sha256: file.sha256,
          })),
        })),
        unavailable: [],
      }),
    ).hash;
    expect(preview.inventory.sha256).toBe(digest);
    expect(preview.inventory).toStrictEqual({
      source_sha256: fixture.source.checkpoint.sha256,
      captured_attempts: 1,
      unavailable_attempts: 0,
      files: fixture.files.length,
      bytes: fixture.files.reduce((total, file) => total + file.bytes, 0),
      sha256: digest,
      unavailable: [],
    });
    expect('inventory' in previewAnalysis(fixture.source, 0)).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the selector excludes only the duplicate derived report HTML', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-inventory-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    const report = 'results/revisions/revision-1/report.html';
    const kept = 'evidence/report.html';
    const rebuilt = withNative(fixture, (native) => {
      native.files.push(
        { path: report, bytes: 64, sha256: 'a'.repeat(64) },
        { path: kept, bytes: 32, sha256: 'b'.repeat(64) },
      );
    });
    const inventory = await selectAnalysisInventory(
      storeFor(
        new Map([
          [rebuilt.page.hash, rebuilt.page.bytes],
          [rebuilt.native.hash, rebuilt.native.bytes],
        ]),
      ),
      'fixture',
      rebuilt.source,
      new AbortController().signal,
    );
    expect(inventory.inventory.files).toBe(fixture.files.length + 1);
    const expectedPaths = [...fixture.files.map((file) => file.path), kept].toSorted(
      orderByCodePoint,
    );
    expect(inventory.trials[0]?.files.map((file) => file.path)).toStrictEqual(expectedPaths);
    expect(inventory.inventory.bytes).toBe(
      fixture.files.reduce((total, file) => total + file.bytes, 0) + 32,
    );
    expect(inventory.trials[0]?.files.some((file) => file.path === report)).toBe(false);
    expect(inventory.trials[0]?.files.some((file) => file.path === kept)).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the selector rejects changed page identity with a stable code', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-inventory-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    const changed = withPage(fixture, (page) => {
      page.selection_sha256 = 'e'.repeat(64);
    });
    await expect(
      selectAnalysisInventory(
        storeFor(new Map([[changed.page.hash, changed.page.bytes]])),
        'fixture',
        changed.source,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'ANALYSIS_SELECTION_INVALID' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('unavailable attempts are counted and listed separately from captured attempts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-inventory-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    const rebuilt = withPage(
      fixture,
      (page) => {
        page.entries.push(unavailableEntry(1, 3), unavailableEntry(2, 4));
      },
      (manifest) => {
        manifest.result_entries = 3;
        manifest.progress.total = 3;
        manifest.progress.completed = 1;
        manifest.progress.failed = 2;
      },
    );
    const selection = await selectAnalysisInventory(
      storeFor(
        new Map([
          [rebuilt.page.hash, rebuilt.page.bytes],
          [fixture.native.hash, fixture.native.bytes],
        ]),
      ),
      'fixture',
      rebuilt.source,
      new AbortController().signal,
    );
    expect(selection.inventory.captured_attempts).toBe(1);
    expect(selection.inventory.unavailable_attempts).toBe(2);
    expect(selection.inventory.unavailable).toStrictEqual([
      {
        trial_id: 'unavailable-1',
        attempt: 3,
        ordinal: 1,
        status: 'failed',
      },
      {
        trial_id: 'unavailable-2',
        attempt: 4,
        ordinal: 2,
        status: 'failed',
      },
    ]);
    expect(selection.unavailable.map((entry) => entry.trial_id)).toStrictEqual([
      'unavailable-1',
      'unavailable-2',
    ]);
    expect(selection.trials.map((trial) => trial.entry.trial_id)).toStrictEqual([
      fixture.trial.trial_id,
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('an acknowledged grading revision supplies the selected files and prefix', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-inventory-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    const native = controllerTrialCheckpointSchema.parse(
      parseJson(Buffer.from(fixture.native.bytes).toString('utf8')),
    );
    const nativeEncoded = canonicalJson(toJsonValue(native));
    const scope = controllerActionClaimSchema.strip().parse(fixture.source.manifest);
    const grade = {
      path: `grades/${native.trial_id}/revision.json`,
      bytes: 128,
      sha256: sha256(Buffer.from('revision')),
    };
    const revisionScope = {
      ...scope,
      request_id: randomUUID(),
      action_revision: native.action_revision + 1,
    };
    const attempt = native.attempts[0];
    if (!attempt) {
      throw new Error('Fixture native attempt missing.');
    }
    const baseline = controllerSavedTrialCheckpointSchema.parse({
      ...revisionScope,
      protocol: 'controller_saved_trial_v1',
      action: 'grade',
      source_checkpoint: {
        key: trialCaptureKey(native, nativeEncoded.hash),
        bytes: nativeEncoded.bytes.length,
        sha256: nativeEncoded.hash,
      },
      source: native,
      attempt: { ...attempt, grade: grade.path },
      files: [...native.files, grade],
    });
    const baselineEncoded = canonicalJson(toJsonValue(baseline));
    const head = {
      ...revisionScope,
      protocol: 'controller_saved_trial_head_v1' as const,
      grade_id: randomUUID(),
      trial_id: native.trial_id,
      attempt: native.attempt,
      source_sha256: nativeEncoded.hash,
      checkpoint: {
        key: controllerSavedKey(
          revisionScope,
          native.trial_id,
          native.attempt,
          baselineEncoded.hash,
        ),
        bytes: baselineEncoded.bytes.length,
        sha256: baselineEncoded.hash,
      },
      grade_sha256: grade.sha256,
      verdict: 'passed' as const,
    };
    const rebuilt = withPage(
      fixture,
      (page) => {
        page.action_revision = revisionScope.action_revision;
        const entry = page.entries[0];
        if (!entry) {
          throw new Error('Fixture page entry missing.');
        }
        entry.grading_revision = head;
      },
      (manifest) => {
        manifest.action_revision = revisionScope.action_revision;
      },
    );
    const selection = await selectAnalysisInventory(
      storeFor(
        new Map([
          [rebuilt.page.hash, rebuilt.page.bytes],
          [fixture.native.hash, fixture.native.bytes],
          [baselineEncoded.hash, baselineEncoded.bytes],
        ]),
      ),
      'fixture',
      rebuilt.source,
      new AbortController().signal,
    );
    expect(selection.trials[0]?.baseline).toStrictEqual(baseline);
    expect(selection.trials[0]?.files).toStrictEqual(
      [...native.files, grade].toSorted((left, right) => orderByCodePoint(left.path, right.path)),
    );
    expect(selection.trials[0]?.prefix).toBe(
      capturePrefix({
        org_id: scope.org_id,
        evaluation_id: scope.evaluation_id,
        id: scope.execution_id,
      }),
    );
    expect(selection.inventory.files).toBe(native.files.length + 1);
    expect(selection.inventory.bytes).toBe(
      native.files.reduce((total, file) => total + file.bytes, 0) + grade.bytes,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('accepts exactly 500 attempts and rejects 501', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-inventory-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    const scope = controllerActionClaimSchema.strip().parse(fixture.source.manifest);
    const sourceFor = (count: number) => {
      const captured = readPage(fixture).entries[0];
      if (!captured) {
        throw new Error('Fixture page entry missing.');
      }
      const entries = [
        captured,
        ...Array.from({ length: count - 1 }, (_, index) => unavailableEntry(index + 1, index + 3)),
      ];
      const chunks = Array.from({ length: Math.ceil(entries.length / 100) }, (_, index) =>
        entries.slice(index * 100, index * 100 + 100),
      );
      const bodies = new Map([[fixture.native.hash, fixture.native.bytes]]);
      const pages: Array<z.infer<typeof controllerResultPageSchema>['next']> = [];
      let next: z.infer<typeof controllerResultPageSchema>['next'] = null;
      for (let index = chunks.length - 1; index >= 0; index--) {
        const encodedPage = canonicalJson(
          toJsonValue(
            controllerResultPageSchema.parse({
              ...scope,
              protocol: 'controller_result_page_v1',
              selection_sha256: fixture.source.manifest.selection_sha256,
              entries: chunks[index],
              next,
            }),
          ),
        );
        next = {
          key: controllerReportKey(scope, encodedPage.hash, 'page'),
          bytes: encodedPage.bytes.length,
          sha256: encodedPage.hash,
        };
        bodies.set(encodedPage.hash, encodedPage.bytes);
        pages.push(next);
      }
      const first = pages.at(-1);
      if (!first) {
        throw new Error('Fixture result page missing.');
      }
      const manifest = structuredClone(fixture.source.manifest);
      manifest.result_entries = count;
      manifest.result_pages = first;
      manifest.progress.total = count;
      manifest.progress.completed = 1;
      manifest.progress.failed = count - 1;
      const encodedManifest = canonicalJson(toJsonValue(manifest));
      return {
        bodies,
        source: analysisSourceCheckpointSchema.parse({
          config: fixture.source.config,
          manifest,
          checkpoint: {
            key: fixture.source.checkpoint.key,
            bytes: encodedManifest.bytes.length,
            sha256: encodedManifest.hash,
          },
        }),
      };
    };
    const accepted = sourceFor(analysisInputLimits.attempts);
    const selection = await selectAnalysisInventory(
      storeFor(accepted.bodies),
      'fixture',
      accepted.source,
      new AbortController().signal,
    );
    expect(selection.inventory.captured_attempts).toBe(1);
    expect(selection.inventory.unavailable_attempts).toBe(analysisInputLimits.attempts - 1);
    const rejected = sourceFor(analysisInputLimits.attempts + 1);
    await expect(
      selectAnalysisInventory(
        storeFor(rejected.bodies),
        'fixture',
        rejected.source,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'ANALYSIS_SELECTION_TOO_LARGE' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('accepts exactly 128 MiB and rejects one byte more', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-inventory-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    const used = fixture.files.reduce((total, file) => total + file.bytes, 0);
    const atLimit = withNative(fixture, (native) => {
      native.files.push({
        path: 'evidence/boundary.bin',
        bytes: analysisInputLimits.bytes - used,
        sha256: sha256(Buffer.from('at-limit')),
      });
    });
    const selection = await selectAnalysisInventory(
      storeFor(
        new Map([
          [atLimit.page.hash, atLimit.page.bytes],
          [atLimit.native.hash, atLimit.native.bytes],
        ]),
      ),
      'fixture',
      atLimit.source,
      new AbortController().signal,
    );
    expect(selection.inventory.bytes).toBe(analysisInputLimits.bytes);
    const overLimit = withNative(fixture, (native) => {
      native.files.push({
        path: 'evidence/boundary.bin',
        bytes: analysisInputLimits.bytes - used + 1,
        sha256: sha256(Buffer.from('over-limit')),
      });
    });
    await expect(
      selectAnalysisInventory(
        storeFor(
          new Map([
            [overLimit.page.hash, overLimit.page.bytes],
            [overLimit.native.hash, overLimit.native.bytes],
          ]),
        ),
        'fixture',
        overLimit.source,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'ANALYSIS_SELECTION_TOO_LARGE' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('reports no captured attempts instead of a source mismatch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-inventory-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    const rebuilt = withPage(fixture, (page) => {
      const entry = page.entries[0];
      if (!entry) {
        throw new Error('Fixture page entry missing.');
      }
      entry.checkpoint = null;
      entry.task_may_have_started = false;
      entry.status = 'failed';
    });
    const failure = await selectAnalysisInventory(
      storeFor(new Map([[rebuilt.page.hash, rebuilt.page.bytes]])),
      'fixture',
      rebuilt.source,
      new AbortController().signal,
    ).catch((error: unknown) => error);
    if (!(failure instanceof ApiError)) {
      throw new Error('Expected an analysis selection ApiError.');
    }
    expect(failure).toMatchObject({ code: 'ANALYSIS_SELECTION_INVALID' });
    expect(failure.message).toContain('No captured attempts are available for analysis');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('known preparation failures keep their stable code and message', () => {
  expect(
    analysisPreparationMessage(
      new ApiError(409, 'ANALYSIS_SOURCE_STALE', 'The selected result changed.'),
    ),
  ).toBe('ANALYSIS_SOURCE_STALE: The selected result changed.');
  expect(
    analysisPreparationMessage(
      new ApiError(409, 'ANALYSIS_SELECTION_TOO_LARGE', 'Retained input is too large.'),
    ),
  ).toBe('ANALYSIS_SELECTION_TOO_LARGE: Retained input is too large.');
  expect(analysisPreparationMessage(new Error('internal database password'))).toBe(
    'Analysis preparation failed; no model was launched. Inspect the retained controller diagnostics.',
  );
});

const readyRow = (overrides: Partial<ReadyAnalysisRow> = {}): ReadyAnalysisRow => ({
  trial_id: 'slot-0',
  attempt: 1,
  has_attempt: true,
  active: false,
  current: true,
  sanitized: true,
  released: true,
  checkpoint: { key: 'fixture/a', bytes: 128, sha256: 'a'.repeat(64) },
  grading_checkpoint_sha256: null,
  status: 'completed',
  task_may_have_started: true,
  ordinal: 0,
  outcome: null,
  grading_revision: null,
  ...overrides,
});

test('ready selection keeps order, counts and the digest over selected trials only', () => {
  const rows = [
    readyRow({ trial_id: 'slot-0', grading_checkpoint_sha256: 'c'.repeat(64) }),
    readyRow({
      trial_id: 'slot-1',
      attempt: 2,
      checkpoint: { key: 'fixture/b', bytes: 128, sha256: 'b'.repeat(64) },
    }),
  ];
  const selection = readyAnalysisSelection(2, rows);
  expect(selection).toStrictEqual({
    source: 'ready',
    selected: 2,
    total: 2,
    sha256: canonicalJson(
      toJsonValue([
        {
          trial_id: 'slot-0',
          attempt: 1,
          checkpoint_sha256: 'a'.repeat(64),
          grading_checkpoint_sha256: 'c'.repeat(64),
        },
        {
          trial_id: 'slot-1',
          attempt: 2,
          checkpoint_sha256: 'b'.repeat(64),
          grading_checkpoint_sha256: null,
        },
      ]),
    ).hash,
    trials: [
      {
        trial_id: 'slot-0',
        attempt: 1,
        checkpoint_sha256: 'a'.repeat(64),
        grading_checkpoint_sha256: 'c'.repeat(64),
      },
      {
        trial_id: 'slot-1',
        attempt: 2,
        checkpoint_sha256: 'b'.repeat(64),
        grading_checkpoint_sha256: null,
      },
    ],
    unavailable: [],
  });
  expect(readyAnalysisSelection(2, rows)).toStrictEqual(selection);
  expect(
    readyAnalysisSelection(
      2,
      rows.map((row) =>
        row.trial_id === 'slot-0' ? { ...row, grading_checkpoint_sha256: 'd'.repeat(64) } : row,
      ),
    ).sha256,
  ).not.toBe(selection.sha256);
});

test('ready selection reports the first blocking reason for every unready slot', () => {
  const selection = readyAnalysisSelection(5, [
    readyRow({ trial_id: 'slot-0' }),
    readyRow({
      trial_id: 'slot-1',
      active: true,
      sanitized: false,
      released: false,
      checkpoint: null,
    }),
    readyRow({ trial_id: 'slot-2', released: false }),
    readyRow({
      trial_id: 'slot-3',
      has_attempt: false,
      sanitized: false,
      released: false,
      checkpoint: null,
    }),
    readyRow({ trial_id: 'slot-4', sanitized: false, released: false }),
  ]);
  expect({
    selected: selection.selected,
    total: selection.total,
    unavailable: selection.unavailable,
  }).toStrictEqual({
    selected: 1,
    total: 5,
    unavailable: [
      { trial_id: 'slot-1', reason: 'running' },
      { trial_id: 'slot-2', reason: 'not_released' },
      { trial_id: 'slot-3', reason: 'no_attempt' },
      { trial_id: 'slot-4', reason: 'not_sanitized' },
    ],
  });
});

test('the stored ready source accepts one entry per selected trial and legacy finalized rows are unchanged', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-inventory-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    expect(analysisReadySourceCheckpointSchema.parse(fixture.readySource)).toStrictEqual(
      fixture.readySource,
    );
    expect(
      analysisReadySourceCheckpointSchema.safeParse({ ...fixture.readySource, extra: true })
        .success,
    ).toBe(false);
    expect(analysisSourceCheckpointSchema.parse(fixture.source)).toStrictEqual(fixture.source);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the stored ready source rejects a mismatched digest, entry, grading reference, coverage or evaluation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-inventory-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    const source = () => structuredClone(fixture.readySource);
    const rejects = (candidate: ReturnType<typeof source>) => {
      expect(analysisReadySourceCheckpointSchema.safeParse(candidate).success).toBe(false);
    };
    const rehash = (candidate: ReturnType<typeof source>) => {
      candidate.selection.sha256 = canonicalJson(toJsonValue(candidate.selection.trials)).hash;
      return candidate;
    };
    const firstEntry = (candidate: ReturnType<typeof source>) => {
      const entry = candidate.entries[0];
      if (!entry) {
        throw new Error('Fixture ready entry missing.');
      }
      return entry;
    };
    const firstTrial = (candidate: ReturnType<typeof source>) => {
      const trial = candidate.selection.trials[0];
      if (!trial) {
        throw new Error('Fixture ready trial missing.');
      }
      return trial;
    };

    const digest = source();
    digest.selection.sha256 = '0'.repeat(64);
    rejects(digest);

    const trial = source();
    firstEntry(trial).trial_id = 'other-trial';
    rejects(trial);

    const grading = source();
    firstTrial(grading).grading_checkpoint_sha256 = 'a'.repeat(64);
    rejects(rehash(grading));

    const absent = source();
    absent.entries = [];
    absent.selection.selected = 0;
    absent.selection.trials = [];
    rejects(rehash(absent));

    const evaluation = source();
    evaluation.config.evaluation_id = randomUUID();
    rejects(evaluation);

    const extraEntry = source();
    extraEntry.entries.push(structuredClone(firstEntry(extraEntry)));
    rejects(extraEntry);

    const duplicate = source();
    duplicate.entries.push(structuredClone(firstEntry(duplicate)));
    duplicate.selection.trials.push(structuredClone(firstTrial(duplicate)));
    duplicate.selection.selected = 2;
    duplicate.selection.total = Math.max(duplicate.selection.total, 2);
    rejects(rehash(duplicate));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the selector verifies a frozen ready source with the same per-entry checks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-inventory-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    const store = storeFor(new Map([[fixture.native.hash, fixture.native.bytes]]));
    const selection = await selectAnalysisInventory(
      store,
      'fixture',
      fixture.readySource,
      new AbortController().signal,
    );
    const native = controllerTrialCheckpointSchema.parse(
      parseJson(Buffer.from(fixture.native.bytes).toString('utf8')),
    );
    expect(selection.inventory.source_sha256).toBe(fixture.readySelection.sha256);
    expect(selection.inventory.captured_attempts).toBe(1);
    expect(selection.inventory.unavailable).toStrictEqual([]);
    expect(selection.unavailable).toStrictEqual([]);
    expect(selection.trials.map((trial) => trial.entry.trial_id)).toStrictEqual([
      fixture.trial.trial_id,
    ]);
    expect(selection.trials[0]?.prefix).toBe(trialCapturePrefix(native));

    const lineage = readySourceAround(fixture, (checkpoint) => {
      checkpoint.execution_id = randomUUID();
    });
    const lineageSha = lineage.source.entries[0]?.checkpoint?.sha256;
    expect.assert(lineageSha);
    await expect(
      selectAnalysisInventory(
        storeFor(new Map([[lineageSha, lineage.bytes]])),
        'fixture',
        lineage.source,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'ANALYSIS_SELECTION_INVALID' });

    const config = readySourceAround(fixture, (checkpoint) => {
      checkpoint.config_sha256 = '0'.repeat(64);
    });
    const configSha = config.source.entries[0]?.checkpoint?.sha256;
    expect.assert(configSha);
    await expect(
      selectAnalysisInventory(
        storeFor(new Map([[configSha, config.bytes]])),
        'fixture',
        config.source,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'ANALYSIS_SELECTION_INVALID' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
