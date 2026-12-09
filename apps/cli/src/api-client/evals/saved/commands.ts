import type { Command } from 'commander';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { printResult, shellArgument, type OutputMode } from '../../../presentation.ts';
import { executionSummary } from '../execution/access.ts';
import { requestSavedEvaluation } from './request.ts';
import type { savedActionOptionsSchema } from './saved.schema.ts';

const actions = [
  { name: 'grade', action: 'grade' },
  { name: 'review', action: 'judge' },
  { name: 'rerun', action: 'rerun' },
  { name: 'render', action: 'render' },
] as const;

export const registerSavedExecutionActions = (
  executions: Command,
  account: () => z.infer<typeof accountOptionsSchema>,
  mode: () => OutputMode,
) => {
  for (const { name, action } of actions) {
    executions
      .command(name)
      .description(
        action === 'judge'
          ? 'Review unresolved saved expectations with a separate model allowance; never rerun tasks'
          : action === 'grade'
            ? 'Grade saved evidence without rerunning tasks or calling models'
            : action === 'render'
              ? 'Regenerate a report from saved grades without changing grades or calling models'
              : 'Rerun selected saved trials as new attempts; tasks may cause external side effects',
      )
      .requiredOption('--evaluation <id>', 'Evaluation ID')
      .requiredOption('--execution <id>', 'Execution ID')
      .option(
        '--trial <id>',
        'Select this saved trial; repeat for more (default: all saved trials)',
        (value: string, previous: string[]) => [...previous, value],
        [],
      )
      .option(
        '--baseline <sha256>',
        'For review only: explicitly recover a retained stopped review checkpoint',
      )
      .option('--dry-run', 'Read the exact saved selection without submitting or writing a receipt')
      .option('--receipt <file>', 'New private action receipt destination')
      .option('--resume <file>', 'Reuse this saved action request after an uncertain response')
      .action(async (query: z.input<typeof savedActionOptionsSchema>) => {
        const result = await requestSavedEvaluation(action, account(), query);
        printResult(
          'execution' in result
            ? { ...result, execution: executionSummary(result.execution) }
            : result,
          mode(),
          {
            title: 'execution' in result ? `${name} request confirmed` : `Saved ${name} preview`,
            fields: [
              ['Execution', query.execution],
              ['Task reruns', action !== 'rerun' ? 'None' : 'Selected trials'],
              [
                'Model calls',
                action !== 'rerun' && action !== 'judge'
                  ? '0'
                  : 'May occur within the accepted allowance',
              ],
            ],
            next:
              'next_action' in result && result.receipt_path
                ? `${result.next_action.argv.map(shellArgument).join(' ')}. Keep receipt: ${shellArgument(result.receipt_path)}`
                : 'Submit the same selection without --dry-run when ready. Preview does not reserve capacity or prove worker release.',
          },
        );
      });
  }
};
