import type { Command } from 'commander';
import type { z } from 'zod';
import { loadAccount } from '../account.ts';
import { apiClientError } from '../client.ts';
import { printResult } from '../../presentation.ts';
import {
  cancelExecution,
  executionHistory,
  executionReadError,
  readExecution,
} from './execution/access.ts';
import { executionIdsSchema } from './execution/execution.schema.ts';
import { downloadEvidence } from './results/results.ts';
import type { downloadOptionsSchema } from './results/results.schema.ts';
import { executionListOptionsSchema } from './history/options.schema.ts';
import type { EvaluationCommandContext } from './command-context.ts';
import { registerExecutionWatch } from './watch-command.ts';
import { registerExecutionResults } from './results-command.ts';

const registerExecutionList = (
  executions: Command,
  { account, mode }: EvaluationCommandContext,
) => {
  executions
    .command('list')
    .description('List execution summaries for one evaluation, newest first')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .option('--limit <number>', 'Page size from 1 to 100 (default: 25)')
    .option('--cursor <cursor>', 'Continue from the previous page cursor')
    .action(async (query: z.input<typeof executionListOptionsSchema>) => {
      const parsed = executionListOptionsSchema.safeParse(query);
      if (!parsed.success) {
        throw apiClientError(
          'EXECUTION_OPTIONS_INVALID',
          'Select a valid evaluation ID, limit from 1 to 100 and execution cursor.',
        );
      }
      const { evaluation: id, ...page } = parsed.data;
      const result = await executionHistory(account(), id, page);
      printResult(result, mode(), {
        title: 'Executions',
        fields: result.items.map((item) => [item.id, item.status]),
        next: result.next_cursor
          ? `malm execution list --evaluation ${id} --limit ${String(result.limit)} --cursor ${result.next_cursor}`
          : `Run malm execution show --evaluation ${id} --execution <id> to read one execution.`,
      });
    });
};

const registerExecutionShow = (
  executions: Command,
  { account, mode }: EvaluationCommandContext,
) => {
  executions
    .command('show')
    .description('Read one execution, its request and its frozen configuration')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .requiredOption('--execution <id>', 'Execution ID')
    .action(async (query: z.input<typeof executionIdsSchema>) => {
      const parsed = executionIdsSchema.safeParse(query);
      if (!parsed.success) {
        throw apiClientError(
          'EXECUTION_OPTIONS_INVALID',
          'Select valid --evaluation and --execution IDs.',
        );
      }
      try {
        const execution = await readExecution(await loadAccount(account()), parsed.data);
        printResult(execution, mode(), {
          title: `Execution ${execution.status}`,
          next: `Run malm execution results --evaluation ${parsed.data.evaluation} --execution ${execution.id} to read its results.`,
          fields: [
            ['Execution', execution.id],
            ['Action', execution.work_request.action],
            ['Request', execution.work_request.request_id],
            [
              'Trials',
              String(execution.selection_manifest?.count ?? execution.selected_trials.length),
            ],
            ['Created', execution.created_at],
            ['Updated', execution.updated_at],
            ...(execution.cancel_requested_at
              ? [['Cancel requested', execution.cancel_requested_at] as const]
              : []),
          ],
        });
      } catch (error) {
        throw executionReadError(error instanceof Error ? error : new Error());
      }
    });
};

const registerExecutionCancel = (
  executions: Command,
  { account, mode, sweepAfter }: EvaluationCommandContext,
) => {
  executions
    .command('cancel')
    .hook('postAction', sweepAfter)
    .description('Explicitly request cancellation; does not prove worker/process stop')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .requiredOption('--execution <id>', 'Execution ID')
    .action(async (query: z.input<typeof executionIdsSchema>) => {
      const result = await cancelExecution(account(), query);
      printResult(result, mode(), {
        title: result.cancellation_recorded
          ? 'Cancellation recorded'
          : 'Execution already terminal',
        fields: [
          ['Status', result.execution.status],
          ['Process stop', 'Unverified'],
        ],
        next: 'Read status using execution watch --once with the same IDs. Require acknowledged resource release; cancellation alone does not prove stop.',
      });
    });
};

const downloadFields = (result: Awaited<ReturnType<typeof downloadEvidence>>) => [
  ['Output', result.output] as const,
  ['Files', String(result.files)] as const,
  ...('historical_attempt' in result
    ? [
        [
          'Historical attempt',
          `${result.historical_attempt.trial_id} / ${String(result.historical_attempt.attempt)}`,
        ] as const,
      ]
    : []),
  ...(result.result_source
    ? [
        [
          'Evidence',
          result.result_source.current ? 'Current grading result' : 'Previous verified result',
        ] as const,
        ['Source request', result.result_source.request_id] as const,
      ]
    : []),
];

const registerExecutionDownload = (
  executions: Command,
  { account, mode }: EvaluationCommandContext,
) => {
  executions
    .command('download')
    .description(
      'Download verified evidence into a new private directory; never overwrites or publishes',
    )
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .requiredOption('--execution <id>', 'Execution ID')
    .option('--trial <id>', 'Historical trial ID; requires --attempt')
    .option('--attempt <number>', 'Finalized historical attempt number; requires --trial')
    .requiredOption(
      '--output <directory>',
      'New private directory beneath an existing parent. Parent links are allowed. The destination must be unused.',
    )
    .option('--timeout <seconds>', 'Optional whole-download deadline in seconds')
    .action(async (query: z.input<typeof downloadOptionsSchema>) => {
      const result = await downloadEvidence(account(), query);
      printResult(result, mode(), {
        title: 'Verified evidence downloaded',
        fields: downloadFields(result),
        next: 'Keep the completed download receipt with these files. A partial transfer must use a fresh output directory.',
      });
    });
};

export const registerExecutionCommands = (
  executions: Command,
  context: EvaluationCommandContext,
) => {
  registerExecutionList(executions, context);
  registerExecutionShow(executions, context);
  registerExecutionWatch(executions, context);
  registerExecutionCancel(executions, context);
  registerExecutionResults(executions, context);
  registerExecutionDownload(executions, context);
};
