import type { Command } from 'commander';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { printResult, type OutputMode } from '../../../presentation.ts';
import { listTrialGrades } from './grading/list.ts';

import { listTrialAttempts } from './attempts.ts';
import type {
  attemptOptionsSchema,
  gradeOptionsSchema,
  trialOptionsSchema,
} from './options.schema.ts';
import { listTrials } from './trials.ts';

export const registerExecutionHistory = (
  executions: Command,
  account: () => z.infer<typeof accountOptionsSchema>,
  mode: () => OutputMode,
) => {
  executions
    .command('trials')
    .description('Read a page of current trials and their retained evidence')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .requiredOption('--execution <id>', 'Execution ID')
    .option('--limit <number>', 'Page size from 1 to 100 (default: 25)')
    .option('--cursor <id>', 'Continue after this trial ID')
    .action(async (query: z.input<typeof trialOptionsSchema>) => {
      const page = await listTrials(account(), query);
      printResult(page, mode(), {
        title: page.items.length ? 'Execution trials' : 'No further trials',
        fields: page.items.map((item) => [
          item.trial_id,
          `${item.status} · attempt ${String(item.attempt)}${item.is_retained ? ' · retained' : ''}`,
        ]),
        next:
          page.next_cursor === null
            ? `Run malm execution attempts --evaluation ${page.evaluation_id} --execution ${page.execution_id} --trial <id> to read a trial’s attempts.`
            : `Continue with malm execution trials --evaluation ${page.evaluation_id} --execution ${page.execution_id} --limit ${String(page.items.length)} --cursor ${page.next_cursor}.`,
      });
    });
  executions
    .command('grades')
    .description('Read grading requests for one retained attempt; does not launch grading')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .requiredOption('--execution <id>', 'Execution ID')
    .requiredOption('--trial <id>', 'Configured trial ID')
    .requiredOption('--attempt <number>', 'Retained attempt number')
    .option('--limit <number>', 'Page size from 1 to 100 (default: 25)')
    .option('--cursor <number>', 'Continue after this grade revision (default: 0)')
    .action(async (query: z.input<typeof gradeOptionsSchema>) => {
      const page = await listTrialGrades(account(), query);
      printResult(page, mode(), {
        title: page.items.length ? 'Grading request history' : 'No further grading requests',
        fields: page.items.map((item) => [
          String(item.revision),
          `${item.status} · ${item.grade_id}`,
        ]),
        next:
          page.next_cursor === null
            ? `Run malm execution results --evaluation ${page.evaluation_id} --execution ${page.execution_id} to read verified results.`
            : `Continue with malm execution grades --evaluation ${page.evaluation_id} --execution ${page.execution_id} --trial ${page.trial_id} --attempt ${String(page.attempt)} --limit ${String(page.items.length)} --cursor ${String(page.next_cursor)}.`,
      });
    });
  executions
    .command('attempts')
    .description('Read a page of retained attempts for one trial; does not run or grade work')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .requiredOption('--execution <id>', 'Execution ID')
    .requiredOption('--trial <id>', 'Configured trial ID')
    .option('--limit <number>', 'Page size from 1 to 100 (default: 25)')
    .option('--cursor <number>', 'Continue after this attempt number (default: 0)')
    .action(async (query: z.input<typeof attemptOptionsSchema>) => {
      const page = await listTrialAttempts(account(), query);
      printResult(page, mode(), {
        title: page.items.length ? 'Retained trial attempts' : 'No further attempts',
        fields: page.items.map((item) => [
          String(item.attempt),
          `${item.status} · ${item.request_id}`,
        ]),
        next:
          page.next_cursor === null
            ? `Run malm execution grades --evaluation ${page.evaluation_id} --execution ${page.execution_id} --trial ${page.trial_id} --attempt <number> to read its grading requests.`
            : `Continue with malm execution attempts --evaluation ${page.evaluation_id} --execution ${page.execution_id} --trial ${page.trial_id} --limit ${String(page.items.length)} --cursor ${String(page.next_cursor)}.`,
      });
    });
};
