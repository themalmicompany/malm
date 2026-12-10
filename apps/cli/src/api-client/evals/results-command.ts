import type { Command } from 'commander';
import type { z } from 'zod';
import { printResult, shellArgument } from '../../presentation.ts';
import { preparationFailureText } from './execution/status.ts';
import { readResults } from './results/results.ts';
import type { resultOptionsSchema } from './results/results.schema.ts';
import type { EvaluationCommandContext } from './command-context.ts';

type ResultData = Awaited<ReturnType<typeof readResults>>['data'];

const failureFields = (data: ResultData) => {
  const trialFailures = 'trial_failures' in data ? data.trial_failures : undefined;
  const preparationFailure = 'preparation_failure' in data ? data.preparation_failure : undefined;
  return [
    ...(preparationFailure
      ? [['Preparation failed', preparationFailureText(preparationFailure)] as const]
      : []),
    ...(trialFailures ?? []).map(
      (failure) =>
        [
          `Trial ${failure.trial_id} / ${String(failure.attempt)}`,
          `${failure.code}: ${failure.message} Next: ${failure.next}`,
        ] as const,
    ),
  ];
};

const sourceFields = (data: ResultData) =>
  data.result_source
    ? [
        [
          'Evidence',
          data.result_source.current ? 'Current grading result' : 'Previous verified result',
        ] as const,
        ['Source request', data.result_source.request_id] as const,
        [
          'Report revision',
          data.result_source.report_revision ?? 'No fresh grading report',
        ] as const,
      ]
    : [];

const observationFields = (data: ResultData) => {
  const observation = 'observation' in data ? data.observation : undefined;
  return [
    ['Evidence capture', observation?.capture ?? 'Unverified'] as const,
    ['Resource release', observation?.release ?? 'Unverified'] as const,
    ...(observation?.failure ? [['Cause', observation.failure.message] as const] : []),
  ];
};

export const registerExecutionResults = (
  executions: Command,
  { account, mode }: EvaluationCommandContext,
) => {
  executions
    .command('results')
    .description('Read verified grades; completed execution alone is not a passing result')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .requiredOption('--execution <id>', 'Execution ID')
    .option('--check', 'CI verdict: 0 passed, 2 failed checks, 3 incomplete or failed execution')
    .option('--timeout <seconds>', 'Optional whole-read deadline in seconds')
    .action(async (query: z.input<typeof resultOptionsSchema>) => {
      const result = await readResults(account(), query);
      printResult(result.data, mode(), {
        title: result.data.message ?? 'Verified execution results',
        next: result.data.next_action
          ? result.data.next_action.argv.map(shellArgument).join(' ')
          : `Run malm analysis start --evaluation ${query.evaluation} --execution ${query.execution} to analyze these results.`,
        fields: [
          ['Status', result.data.status],
          ['Verdict', result.data.verdict],
          ...failureFields(result.data),
          ...sourceFields(result.data),
          ...observationFields(result.data),
        ],
      });
      process.exitCode = result.exitCode;
    });
};
