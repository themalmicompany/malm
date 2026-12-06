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

export const registerAnalysisCommands = (
  analysis: Command,
  account: () => z.infer<typeof accountOptionsSchema>,
  mode: () => OutputMode,
) => {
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
      for (const row of [result.latest, result.matching_success]) {
        if (
          row &&
          (row.evaluation_id !== options.evaluation || row.execution_id !== options.execution)
        ) {
          throw apiClientError(
            'ANALYSIS_SCOPE_INVALID',
            'The analysis overview belongs to another execution.',
          );
        }
      }
      printResult(result, mode(), {
        title: 'Saved analyses',
        fields: [
          ['Latest attempt', result.latest?.id ?? 'None'],
          ['Matching success', result.matching_success?.id ?? 'None'],
        ],
      });
    });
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
      printResult(result, mode(), {
        title: !result.dry_run ? 'Analysis request confirmed' : 'Analysis preview',
        fields: !result.dry_run
          ? [
              ...(result.source === 'ready'
                ? [
                    ['Source', 'ready'] as const,
                    ['Ready selection SHA-256', result.baseline_sha256] as const,
                  ]
                : []),
              ['Analysis', result.analysis.id] as const,
              ['Status', result.analysis.status] as const,
              ['Receipt', result.receipt_path] as const,
            ]
          : [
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
              ['Trials', String(result.trial_count)] as const,
              [
                'Captured / unavailable',
                result.inventory
                  ? `${String(result.inventory.captured_attempts)} / ${String(result.inventory.unavailable_attempts)}`
                  : 'Not requested',
              ] as const,
              ...(result.inventory
                ? [
                    ['Files', String(result.inventory.files)] as const,
                    ['Input bytes', String(result.inventory.bytes)] as const,
                    ['Inventory SHA-256', result.inventory.sha256] as const,
                  ]
                : []),
              ['Model allowance', '16 calls / 524288 conservative tokens'] as const,
            ],
        next: !result.dry_run
          ? `malm analysis show --evaluation ${raw.evaluation} --execution ${raw.execution} --analysis ${result.analysis.id}`
          : 'Submit with --yes when ready. Capacity and live model access are not reserved by preview.',
      });
    });
  for (const cancel of [false, true]) {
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
    command.action(async (raw: z.input<typeof analysisReadOptionsSchema>) => {
      const options = analysisReadOptionsSchema.parse(raw);
      const signal = AbortSignal.timeout(300000),
        selected = await loadAccount(account(), signal);
      const path = `/v1/orgs/${selected.identity.organization.id}/analyses/${options.analysis}`;
      const status = cancel
        ? await requestApiJson(
            selected.origin,
            selected.key,
            path + '/cancel',
            analysisStatusSchema,
            { method: 'POST', statuses: [200], signal },
          )
        : await readApiJson(
            selected.origin,
            selected.key,
            path,
            analysisStatusViewSchema,
            65536,
            signal,
            { 'malm-analysis-view': '1' },
          );
      if (
        status.id !== options.analysis ||
        status.evaluation_id !== options.evaluation ||
        status.execution_id !== options.execution
      ) {
        throw apiClientError(
          'ANALYSIS_SCOPE_INVALID',
          'The analysis status belongs to another request.',
        );
      }
      let output: string | undefined;
      if (options.output) {
        const manifest = await readApiJson(
          selected.origin,
          selected.key,
          path + '/checkpoint',
          analysisCheckpointSchema,
          1024 ** 2,
          signal,
        );
        if (
          !status.output ||
          !status.released_at ||
          jsonHash(manifest) !== status.output.sha256 ||
          manifest.analysis_id !== (status.reused_analysis_id ?? status.id) ||
          manifest.org_id !== selected.identity.organization.id ||
          manifest.evaluation_id !== status.evaluation_id ||
          manifest.execution_id !== status.execution_id ||
          manifest.source_sha256 !== status.source_sha256 ||
          manifest.settings_sha256 !== status.settings_sha256
        ) {
          throw apiClientError(
            'ANALYSIS_SCOPE_INVALID',
            'The analysis checkpoint differs from its acknowledged request.',
          );
        }
        output = await createDownloadOutputDirectory(options.output, [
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
          toJsonValue({
            completed: true,
            analysis: status,
            checkpoint_sha256: status.output.sha256,
          }),
          true,
        );
      }
      printResult({ analysis: status, ...(output ? { output } : {}) }, mode(), {
        title: cancel ? 'Analysis cancellation requested' : 'Saved analysis',
        fields: [
          ['Status', status.status],
          ...(status.message ? [['Message', status.message] as const] : []),
          ['Source current', String(status.is_source_current)],
          ['Settings current', String(status.is_settings_current)],
          ['Resources released', String(status.released_at !== null)],
          ...('view_url' in status &&
          typeof status.view_url === 'string' &&
          status.status === 'completed'
            ? [['View', status.view_url] as const]
            : []),
          ...(output ? [['Output', output] as const] : []),
        ],
      });
    });
  }
};
