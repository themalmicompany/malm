import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import {
  gradeSchema,
  controllerExecutionCheckpointSchema,
  controllerResultPageSchema,
  controllerSavedTrialCheckpointSchema,
  controllerSavedTrialHeadSchema,
  controllerTrialVerdictSchema,
} from '@malm/eval-contracts';
import { expect, test, vi } from 'vitest';
import type * as Client from '../../../apps/cli/src/api-client/client.ts';
import type * as Transfer from '../../../apps/cli/src/api-client/evals/results/transfer.ts';
import { writeDownloadReport } from '../../../apps/cli/src/api-client/evals/results/report.ts';
import { downloadEvidence } from '../../../apps/cli/src/api-client/evals/results/results.ts';
import { analysisFixture } from './analysis.fixture.ts';

const boundary = vi.hoisted(() => ({ context: vi.fn(), request: vi.fn(), artifact: vi.fn() }));
vi.mock('../../../apps/cli/src/api-client/evals/results/context.ts', () => ({
  loadEvidence: boundary.context,
  unchanged: vi.fn(),
}));
vi.mock('../../../apps/cli/src/api-client/client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  requestApiJson: boundary.request,
}));
vi.mock('../../../apps/cli/src/api-client/evals/results/transfer.ts', async (original) => ({
  ...(await original<typeof Transfer>()),
  writeArtifact: boundary.artifact,
}));

test.each(['single', 'batch', 'never started', 'interactive batch'] as const)(
  'opens the %s download report',
  async (layout) => {
    const directory = await mkdtemp(join(await realpath(tmpdir()), 'malm-report-'));
    try {
      const fixture = await analysisFixture(directory);
      const [trial] = fixture.input.trials;
      expect.assert(trial);
      const revision = '20000000-0000-4000-8000-000000000001';
      const reportPath = `results/revisions/${revision}/report.html`;
      const extra = new Map([
        ['results/current.json', JSON.stringify({ revision })],
        [reportPath, '<!doctype html><h1>Detailed trial report</h1>'],
      ]);
      const native = {
        ...trial.source,
        files: [
          ...trial.source.files,
          ...Array.from(extra, ([path, content]) => ({
            path,
            bytes: Buffer.byteLength(content),
            sha256: sha256(Buffer.from(content)),
          })),
        ],
      };
      const encoded = canonicalJson(toJsonValue(native));
      const first = {
        ...trial.entry,
        checkpoint: {
          ...trial.entry.checkpoint,
          sha256: encoded.hash,
          bytes: encoded.bytes.length,
        },
      };
      const unstarted = {
        ...trial.entry,
        ordinal: 1,
        trial_id: 'scenario-0-coding-agent-0-repeat-2',
        repetition: 2,
        status: 'cancelled',
        task_may_have_started: false,
        checkpoint: null,
      };
      const original = fixture.source.manifest;
      const interactive = '<!doctype html><h1>Interactive batch report</h1>';
      const interactiveFile = {
        path: 'interactive-report.html',
        bytes: Buffer.byteLength(interactive),
        sha256: sha256(Buffer.from(interactive)),
      };
      const entries = layout === 'single' ? [first] : [first, unstarted];
      const page = controllerResultPageSchema.parse({
        ...JSON.parse(fixture.page.bytes.toString()),
        entries,
      });
      const pageBytes = canonicalJson(toJsonValue(page));
      const manifest = controllerExecutionCheckpointSchema.parse({
        ...original,
        ...(layout === 'never started' ? { status: 'cancelled' } : {}),
        progress: {
          ...original.progress,
          total: layout === 'batch' || layout === 'interactive batch' ? 2 : 1,
          completed: layout === 'never started' ? 0 : 1,
          cancelled: layout === 'single' ? 0 : 1,
        },
        result_entries: layout === 'never started' ? 0 : entries.length,
        result_pages:
          layout === 'never started'
            ? null
            : {
                ...original.result_pages,
                sha256: pageBytes.hash,
                bytes: pageBytes.bytes.length,
              },
      });
      const hash = canonicalJson(toJsonValue(manifest)).hash;
      boundary.context.mockResolvedValue({
        account: {},
        execution: { org_id: fixture.org, config_snapshot: fixture.input.config },
        root: '/execution',
        manifest,
        hash,
      });
      boundary.request.mockImplementation((_origin, _key, path: string) => {
        if (path.includes('/report')) {
          expect(path).toBe(`/execution/report?baseline=${hash}`);
          return Promise.resolve({ file: layout === 'interactive batch' ? interactiveFile : null });
        }
        return Promise.resolve(
          path.includes('/result-pages') ? { checkpoint_sha256: hash, page } : native,
        );
      });
      boundary.artifact.mockImplementation(
        async (_account, route: string, output: string, file: { path: string; sha256: string }) => {
          const content =
            route === '/execution/artifacts/0'
              ? manifest.inline_report_html
              : route === `/execution/report/files/interactive-report.html?baseline=${hash}`
                ? interactive
                : (extra.get(file.path) ?? (await readFile(join(fixture.root, file.path))));
          expect(sha256(Buffer.from(content))).toBe(file.sha256);
          const destination = join(output, file.path);
          await mkdir(dirname(destination), { recursive: true });
          await writeFile(destination, content, { flag: 'wx' });
        },
      );
      const linkedParent = join(directory, 'linked-parent');
      await symlink(directory, linkedParent);
      const output = join(directory, 'download');
      const result = await downloadEvidence(
        { profile: 'fixture', allowLoopbackHttp: false },
        {
          evaluation: fixture.evaluation,
          execution: fixture.execution,
          output: join(linkedParent, 'download'),
        },
      );
      expect(result.output).toBe(output);
      const root = await readFile(join(output, 'report.html'), 'utf8');
      if (layout === 'never started') {
        expect(root).toBe(original.inline_report_html);
        return;
      }
      const target = `trial-results/0/${reportPath}`;
      expect(await readFile(join(output, target), 'utf8')).toBe(extra.get(reportPath));
      const receipt: unknown = JSON.parse(
        await readFile(join(output, '.malm-download.json'), 'utf8'),
      );
      expect(receipt).toMatchObject({
        complete: true,
        checkpoint_sha256: hash,
        execution_summary_path: 'execution-summary.html',
      });
      expect(await readFile(join(output, 'execution-summary.html'), 'utf8')).toBe(
        original.inline_report_html,
      );
      if (layout === 'interactive batch') {
        expect(root).toBe(interactive);
        expect(receipt).toMatchObject({
          interactive_report: { ...interactiveFile, path: 'report.html' },
        });
      } else if (layout === 'single') {
        expect(root).toContain(`http-equiv="refresh" content="0;url=${target}"`);
      } else {
        expect(root).toContain(`href="${target}"`);
        expect(root).toContain('cancelled (never started)');
        expect(root).toContain('No native evidence');
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('current controller report uses the verified grade while its exact historical revision keeps the captured grade', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'malm-report-'));
  try {
    const fixture = await analysisFixture(directory);
    const [selected] = fixture.input.trials;
    expect.assert(selected);
    const capturedRevision = '20000000-0000-4000-8000-0000000000cc';
    const capturedReportPath = `results/revisions/${capturedRevision}/report.html`;
    const capturedReport =
      '<!doctype html><p data-grade="captured-failed">Captured grade: failed.</p>';
    const gradeId = '00000000-0000-4000-8000-0000000000aa';
    const gradePath = `grades/${selected.entry.trial_id}/${gradeId}.json`;
    const verifiedGrade = gradeSchema.parse({
      grade_id: gradeId,
      execution_id: fixture.execution,
      trial_id: selected.entry.trial_id,
      created_at: '2026-11-04T08:02:00.000Z',
      grader: { name: 'fixture', version: '1' },
      grading_policy: 'independent-v1',
      checks: { requirements: [], findings: [] },
      reviews: [],
      limitations: [],
    });
    const gradeBody = JSON.stringify(verifiedGrade, null, 2);
    const extra = new Map<string, string>([
      ['results/current.json', JSON.stringify({ revision: capturedRevision })],
      [capturedReportPath, capturedReport],
      [gradePath, gradeBody],
    ]);
    const native = {
      ...selected.source,
      files: [
        ...selected.source.files,
        ...['results/current.json', capturedReportPath].map((path) => {
          const content = extra.get(path);
          expect.assert(content !== undefined);
          return { path, bytes: Buffer.byteLength(content), sha256: sha256(Buffer.from(content)) };
        }),
      ],
    };
    const nativeEncoded = canonicalJson(toJsonValue(native));
    const gradeFile = {
      path: gradePath,
      bytes: Buffer.byteLength(gradeBody),
      sha256: sha256(Buffer.from(gradeBody)),
    };
    const originalAttempt = native.attempts[0];
    expect.assert(originalAttempt);
    const savedScope = {
      org_id: fixture.org,
      evaluation_id: fixture.evaluation,
      execution_id: fixture.execution,
      request_id: '20000000-0000-4000-8000-0000000000bb',
      controller_id: fixture.controller,
      action_revision: selected.source.action_revision + 1,
    };
    const revised = controllerSavedTrialCheckpointSchema.parse({
      ...savedScope,
      protocol: 'controller_saved_trial_v1',
      action: 'grade',
      source_checkpoint: {
        key: 'fixture/source',
        sha256: nativeEncoded.hash,
        bytes: nativeEncoded.bytes.length,
      },
      source: native,
      attempt: { ...originalAttempt, grade: gradePath },
      files: [...native.files, gradeFile],
    });
    const revisedEncoded = canonicalJson(toJsonValue(revised));
    const verified = controllerSavedTrialHeadSchema.parse({
      ...savedScope,
      protocol: 'controller_saved_trial_head_v1',
      grade_id: gradeId,
      trial_id: selected.entry.trial_id,
      attempt: selected.entry.attempt,
      source_sha256: nativeEncoded.hash,
      checkpoint: {
        key: 'fixture/saved',
        sha256: revisedEncoded.hash,
        bytes: revisedEncoded.bytes.length,
      },
      grade_sha256: gradeFile.sha256,
      verdict: 'passed',
    });
    const captured = controllerTrialVerdictSchema.parse({
      manifest_sha256: nativeEncoded.hash,
      trial_id: selected.entry.trial_id,
      attempt: selected.entry.attempt,
      grade_sha256: 'c'.repeat(64),
      verdict: 'failed',
    });
    const entryCheckpoint = selected.entry.checkpoint;
    expect.assert(entryCheckpoint);
    const page = controllerResultPageSchema.parse({
      ...savedScope,
      protocol: 'controller_result_page_v1',
      selection_sha256: fixture.source.manifest.selection_sha256,
      entries: [
        {
          ...selected.entry,
          checkpoint: {
            ...entryCheckpoint,
            sha256: nativeEncoded.hash,
            bytes: nativeEncoded.bytes.length,
          },
          grading: captured,
          grading_revision: verified,
        },
      ],
      next: null,
    });
    const pageBytes = canonicalJson(toJsonValue(page));
    const original = fixture.source.manifest;
    const resultPages = original.result_pages;
    expect.assert(resultPages);
    const manifest = controllerExecutionCheckpointSchema.parse({
      ...original,
      request_id: savedScope.request_id,
      action_revision: savedScope.action_revision,
      result_entries: 1,
      result_pages: {
        ...resultPages,
        sha256: pageBytes.hash,
        bytes: pageBytes.bytes.length,
      },
    });
    const hash = canonicalJson(toJsonValue(manifest)).hash;
    boundary.context.mockResolvedValue({
      account: { origin: 'https://fixture.invalid', key: 'fixture-key' },
      execution: { org_id: fixture.org, config_snapshot: fixture.input.config },
      root: '/execution',
      manifest,
      hash,
    });
    boundary.request.mockImplementation((_origin, _key, path: string) => {
      if (path.includes('/grades/')) {
        return Promise.resolve(revised);
      }
      if (path.includes('/report')) {
        return Promise.resolve({ file: null });
      }
      return path.includes('/result-pages')
        ? Promise.resolve({ checkpoint_sha256: hash, page })
        : Promise.resolve(native);
    });
    boundary.artifact.mockImplementation(
      async (_account, route: string, output: string, file: { path: string; sha256: string }) => {
        const content =
          route === '/execution/artifacts/0'
            ? manifest.inline_report_html
            : (extra.get(file.path) ?? (await readFile(join(fixture.root, file.path))));
        expect(sha256(Buffer.from(content))).toBe(file.sha256);
        const destination = join(output, file.path);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, content, { flag: 'wx' });
      },
    );
    const output = join(directory, 'download');
    await downloadEvidence(
      { profile: 'fixture', allowLoopbackHttp: false },
      { evaluation: fixture.evaluation, execution: fixture.execution, output },
    );
    const report = await readFile(join(output, 'report.html'), 'utf8');
    expect(report).toContain(
      `href="grading-revisions/0/grades/${selected.entry.trial_id}/${gradeId}.json">passed</a>`,
    );
    expect(report).toContain(
      `href="trial-results/0/results/revisions/${capturedRevision}/report.html">Original trial report</a>`,
    );
    expect(report).not.toContain('Captured grade: failed.');
    expect(await readFile(join(output, 'trial-results', '0', capturedReportPath), 'utf8')).toBe(
      capturedReport,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('shows a newer saved verdict before linking to the original single-trial HTML', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'malm-report-'));
  try {
    const savedGrade = 'grading-revisions/0/grades/updated.json';
    const originalReport = 'trial-results/0/results/revisions/original/report.html';
    await writeDownloadReport(
      directory,
      'Unleash',
      [
        {
          scenario: 'Check rollout',
          agent: 'OpenCode',
          repetition: 1,
          status: 'completed',
          verdict: 'failed',
          report: originalReport,
          evidence: 'trial-results/0',
          savedGrade,
        },
      ],
      false,
    );
    const html = await readFile(join(directory, 'report.html'), 'utf8');
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).toContain(`href="${savedGrade}">failed</a>`);
    expect(html).toContain(`href="${originalReport}">Original trial report</a>`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
