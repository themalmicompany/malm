import { join } from 'node:path';
import type { Command } from 'commander';
import type { z } from 'zod';
import { toJsonValue } from '@malm/contracts';
import {
  analysisCheckpointSchema,
  analysisStatusSchema,
  analysisStatusViewSchema,
  analysisOverviewSchema,
} from '@malm/eval-contracts';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { loadAccount } from '../../account.ts';
import { apiClientError, readApiJson, requestApiJson } from '../../client.ts';
import { writeLocalJson } from '../../files/local.ts';
import { printResult, type OutputMode } from '../../../presentation.ts';
import { createDownloadOutputDirectory, writeArtifact } from '../results/transfer.ts';
import { executionIdsSchema } from '../execution/execution.schema.ts';
import { jsonHash } from '../setup/definition.ts';
import type { analysisOptionsSchema } from './analysis.schema.ts';
import { analysisReadOptionsSchema } from './analysis.schema.ts';
import { analysisPath, submitAnalysis } from './request.ts';

type Context = { account: () => z.infer<typeof accountOptionsSchema>; mode: () => OutputMode };
type Account = Awaited<ReturnType<typeof loadAccount>>;
type ReadOptions = z.infer<typeof analysisReadOptionsSchema>;
type Status = z.infer<typeof analysisStatusSchema> | z.infer<typeof analysisStatusViewSchema>;
type Submitted = Awaited<ReturnType<typeof submitAnalysis>>;
type Field = readonly [string, string];

const listNext = (options: z.infer<typeof executionIdsSchema>, latest: string | undefined) => {
  const ids = `--evaluation ${options.evaluation} --execution ${options.execution}`;
  return latest
    ? `Run malm analysis show ${ids} --analysis ${latest} to read the latest analysis.`
    : `Run malm analysis start ${ids} --dry-run to preview an analysis.`;
};

const registerList = (analysis: Command, { account, mode }: Context) => {
  analysis
    .command('list')
    .description('List the latest attempt and last matching successful analysis; no model calls')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .requiredOption('--execution <id>', 'Execution ID')
    .action(async (raw: z.input<typeof executionIdsSchema>) => {
      const options = executionIdsSchema.parse(raw),
        selected = await loadAccount(account());
      const result = await readApiJson(
        selected.origin,
        selected.key,
        analysisPath(selected.identity.organization.id, options.evaluation, options.execution),
        analysisOverviewSchema,
      );
      const foreign = [result.latest, result.matching_success].some(
        (row) =>
          row &&
          (row.evaluation_id !== options.evaluation || row.execution_id !== options.execution),
      );
      if (foreign) {
        throw apiClientError(
          'ANALYSIS_SCOPE_INVALID',
          'The analysis overview belongs to another execution.',
        );
      }
      printResult(result, mode(), {
        title: 'Saved analyses',
        fields: [
          ['Latest attempt', result.latest?.id ?? 'None'],
          ['Matching success', result.matching_success?.id ?? 'None'],
        ],
        next: listNext(options, result.latest?.id),
      });
    });
};

const submittedFields = (result: Extract<Submitted, { dry_run: false }>): Field[] => [
  ...(result.source === 'ready'
    ? [['Source', 'ready'] as const, ['Ready selection SHA-256', result.baseline_sha256] as const]
    : []),
  ['Analysis', result.analysis.id],
  ['Status', result.analysis.status],
  ['Receipt', result.receipt_path],
];

const previewFields = (result: Extract<Submitted, { dry_run: true }>): Field[] => [
  ...(result.ready_selection
    ? [
        ['Source', 'ready'] as const,
        [
          'Ready / total',
          `${String(result.ready_selection.selected)} / ${String(result.ready_selection.total)}`,
        ] as const,
        ['Not ready', String(result.ready_selection.unavailable.length)] as const,
        ['Ready selection SHA-256', result.ready_selection.sha256] as const,
      ]
    : []),
  ['Trials', String(result.trial_count)],
  [
    'Captured / unavailable',
    result.inventory
      ? `${String(result.inventory.captured_attempts)} / ${String(result.inventory.unavailable_attempts)}`
      : 'Not requested',
  ],
  ...(result.inventory
    ? [
        ['Files', String(result.inventory.files)] as const,
        ['Input bytes', String(result.inventory.bytes)] as const,
        ['Inventory SHA-256', result.inventory.sha256] as const,
      ]
    : []),
  ['Model allowance', '16 calls / 524288 conservative tokens'],
];

const registerStart = (analysis: Command, { account, mode }: Context) => {
  analysis
    .command('start')
    .description('Explicitly analyze saved server evidence; never change grades or rerun tasks')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .requiredOption('--execution <id>', 'Execution ID')
    .option('--dry-run', 'Preview source, analyst and separate model allowance')
    .option('--yes', 'Authorize the advisory model job')
    .option('--replace', 'Request a fresh analysis instead of reusing matching success')
    .option('--reviewer <index>', 'Saved coding-agent index, starting at zero', '0')
    .option('--inventory', 'Include the verified selected-file count, bytes and digest in preview')
    .option('--source <source>', 'Preview source: finalized (default) or ready', 'finalized')
    .option('--receipt <file>', 'New private request receipt')
    .option('--resume <file>', 'Replay the unchanged original request after an uncertain response')
    .action(async (raw: z.input<typeof analysisOptionsSchema>) => {
      const result = await submitAnalysis(account(), raw);
      printResult(
        result,
        mode(),
        result.dry_run
          ? {
              title: 'Analysis preview',
              fields: previewFields(result),
              next: 'Submit with --yes when ready. Capacity and live model access are not reserved by preview.',
            }
          : {
              title: 'Analysis request confirmed',
              fields: submittedFields(result),
              next: `malm analysis show --evaluation ${raw.evaluation} --execution ${raw.execution} --analysis ${result.analysis.id}`,
            },
      );
    });
};

const readStatus = async (
  selected: Account,
  { path, cancel }: { path: string; cancel: boolean },
  signal: AbortSignal,
): Promise<Status> =>
  cancel
    ? requestApiJson(selected.origin, selected.key, path + '/cancel', analysisStatusSchema, {
        method: 'POST',
        statuses: [200],
        signal,
      })
    : readApiJson(selected.origin, selected.key, path, analysisStatusViewSchema, 65536, signal, {
        'malm-analysis-view': '1',
      });

const checkStatusScope = (status: Status, options: ReadOptions) => {
  const matches = [
    status.id === options.analysis,
    status.evaluation_id === options.evaluation,
    status.execution_id === options.execution,
  ];
  if (!matches.every(Boolean)) {
    throw apiClientError(
      'ANALYSIS_SCOPE_INVALID',
      'The analysis status belongs to another request.',
    );
  }
};

const checkpointMismatch = () =>
  apiClientError(
    'ANALYSIS_SCOPE_INVALID',
    'The analysis checkpoint differs from its acknowledged request.',
  );

const readCheckpoint = async (
  selected: Account,
  { path, status }: { path: string; status: Status },
  signal: AbortSignal,
) => {
  const manifest = await readApiJson(
    selected.origin,
    selected.key,
    path + '/checkpoint',
    analysisCheckpointSchema,
    1024 ** 2,
    signal,
  );
  if (!status.output || !status.released_at) {
    throw checkpointMismatch();
  }
  const matches = [
    jsonHash(manifest) === status.output.sha256,
    manifest.analysis_id === (status.reused_analysis_id ?? status.id),
    manifest.org_id === selected.identity.organization.id,
    manifest.evaluation_id === status.evaluation_id,
    manifest.execution_id === status.execution_id,
    manifest.source_sha256 === status.source_sha256,
    manifest.settings_sha256 === status.settings_sha256,
  ];
  if (!matches.every(Boolean)) {
    throw checkpointMismatch();
  }
  return { manifest, checkpointSha256: status.output.sha256 };
};

const downloadReport = async (
  selected: Account,
  request: { path: string; status: Status; directory: string },
  signal: AbortSignal,
) => {
  const { path, status } = request;
  const { manifest, checkpointSha256 } = await readCheckpoint(selected, { path, status }, signal);
  const output = await createDownloadOutputDirectory(request.directory, [
    ...manifest.files.map((file) => file.path),
    'analysis-checkpoint.json',
    'download-receipt.json',
  ]);
  for (const [index, file] of manifest.files.entries()) {
    await writeArtifact(selected, `${path}/artifacts/${String(index)}`, output, file, signal);
  }
  await writeLocalJson(join(output, 'analysis-checkpoint.json'), toJsonValue(manifest), true);
  await writeLocalJson(
    join(output, 'download-receipt.json'),
    toJsonValue({ completed: true, analysis: status, checkpoint_sha256: checkpointSha256 }),
    true,
  );
  return output;
};

const viewField = (status: Status): Field[] =>
  'view_url' in status && typeof status.view_url === 'string' && status.status === 'completed'
    ? [['View', status.view_url]]
    : [];

const statusFields = (status: Status, output: string | undefined): Field[] => [
  ['Status', status.status],
  ...(status.message ? [['Message', status.message] as const] : []),
  ['Source current', String(status.is_source_current)],
  ['Settings current', String(status.is_settings_current)],
  ['Resources released', String(status.released_at !== null)],
  ...viewField(status),
  ...(output ? [['Output', output] as const] : []),
];

const readCommand = (analysis: Command, cancel: boolean) => {
  const command = analysis
    .command(cancel ? 'cancel' : 'show')
    .description(
      cancel
        ? 'Request analyst cancellation; retain evidence until stop and release are acknowledged'
        : 'Read saved analysis status or download its verified offline report; no model calls',
    )
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .requiredOption('--execution <id>', 'Execution ID')
    .requiredOption('--analysis <id>', 'Analysis ID');
  if (!cancel) {
    command.option(
      '--output <directory>',
      'New private directory beneath an existing parent. Parent links are allowed. The destination must be unused.',
    );
  }
  return command;
};

const registerRead = (analysis: Command, cancel: boolean, { account, mode }: Context) => {
  readCommand(analysis, cancel).action(async (raw: z.input<typeof analysisReadOptionsSchema>) => {
    const options = analysisReadOptionsSchema.parse(raw);
    const signal = AbortSignal.timeout(300000),
      selected = await loadAccount(account(), signal);
    const path = `/v1/orgs/${selected.identity.organization.id}/analyses/${options.analysis}`;
    const status = await readStatus(selected, { path, cancel }, signal);
    checkStatusScope(status, options);
    const output = options.output
      ? await downloadReport(selected, { path, status, directory: options.output }, signal)
      : undefined;
    printResult({ analysis: status, ...(output ? { output } : {}) }, mode(), {
      title: cancel ? 'Analysis cancellation requested' : 'Saved analysis',
      fields: statusFields(status, output),
      next:
        status.status === 'completed'
          ? 'Open the View link or the Output file to read the analysis.'
          : 'Run malm analysis show again to check its status.',
    });
  });
};

export const registerAnalysisCommands = (
  analysis: Command,
  account: () => z.infer<typeof accountOptionsSchema>,
  mode: () => OutputMode,
) => {
  const context = { account, mode };
  registerList(analysis, context);
  registerStart(analysis, context);
  for (const cancel of [false, true]) {
    registerRead(analysis, cancel, context);
  }
};
