import { cliErrors } from '../../errors.ts';
import type { Command } from 'commander';
import type { z } from 'zod';
import type { evaluationListQuerySchema } from '@malm/eval-contracts';
import { loadAccount } from '../account.ts';
import { listEvaluations } from './list.ts';
import { printResult } from '../../presentation.ts';
import { readDefinition } from './setup/definition.ts';
import { executionIdsSchema } from './execution/execution.schema.ts';
import { registerSavedExecutionActions } from './saved/commands.ts';
import { registerAnalysisCommands } from './analysis/commands.ts';
import { registerExecutionHistory } from './history/commands.ts';
import { sweepTerminalPlanSecrets } from './submission/plan-secret.ts';
import type { EvaluationCommandContext } from './command-context.ts';
import { registerEvaluationSetup } from './setup-command.ts';
import { registerEvaluationExecute } from './execute-command.ts';
import { registerExecutionCommands } from './execution-commands.ts';

const evaluationIdOptionsSchema = executionIdsSchema.pick({ evaluation: true });

const registerEvaluationReads = (
  evaluations: Command,
  { account, mode }: EvaluationCommandContext,
) => {
  evaluations
    .command('list')
    .description('List the selected organization’s evaluations')
    .option('--limit <number>', 'Page size from 1 to 100 (default: 25)')
    .option('--cursor <cursor>', 'Continue from the previous page cursor')
    .action(async (query: z.input<typeof evaluationListQuerySchema>) => {
      const page = await listEvaluations(account(), query);
      printResult(page, mode(), {
        title: page.items.length ? 'Evaluations' : 'No evaluations',
        fields: page.items.map((evaluation) => [
          evaluation.id,
          `${evaluation.name.replaceAll(/\p{Cc}/gu, ' ')} · revision ${String(evaluation.revision)}`,
        ]),
        next: page.next_cursor
          ? `Continue with malm eval list --cursor ${page.next_cursor}.`
          : page.items.length
            ? 'Run malm eval show --evaluation <id> to read one evaluation.'
            : 'Run malm eval setup --init in an evaluation project to create one.',
      });
    });
  evaluations
    .command('show')
    .description('Read one saved evaluation and its configuration summary')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .action(async (query: z.input<typeof evaluationIdOptionsSchema>) => {
      const parsed = evaluationIdOptionsSchema.safeParse(query);
      if (!parsed.success) {
        const [issue] = parsed.error.issues;
        throw cliErrors.invalidArguments(
          `${issue?.path.map(String).join('.') || 'evaluation'}: ${issue?.message ?? 'Invalid evaluation ID.'}`,
        );
      }
      const evaluation = await readDefinition(await loadAccount(account()), parsed.data.evaluation);
      printResult(evaluation, mode(), {
        title: evaluation.name,
        next: `Run malm eval execute --evaluation ${evaluation.id} to run it.`,
        fields: [
          ['Evaluation', evaluation.id],
          ['Revision', String(evaluation.revision)],
          ['Scenarios', String(evaluation.config.scenarios.length)],
          [
            'Agents',
            evaluation.config.agents.map((agent) => `${agent.kind} · ${agent.model}`).join('; '),
          ],
          ['Updated', evaluation.updated_at],
        ],
      });
    });
};

export const registerEvaluationCommands = ({
  program,
  ...options
}: Omit<EvaluationCommandContext, 'sweepAfter'> & { program: Command }) => {
  const evaluations = program
    .command('eval')
    .description('Configure, submit and inspect server evaluations');
  const executions = program
    .command('execution')
    .description('Watch, grade, review and retrieve server executions');
  const analyses = program
    .command('analysis')
    .description('Start, read and cancel advisory analyses');
  const context: EvaluationCommandContext = {
    ...options,
    sweepAfter: async () => {
      await sweepTerminalPlanSecrets(options.account()).catch(() => undefined);
    },
  };
  registerSavedExecutionActions(executions, context.account, context.mode);
  registerExecutionHistory(executions, context.account, context.mode);
  registerAnalysisCommands(analyses, context.account, context.mode);
  registerEvaluationReads(evaluations, context);
  registerEvaluationSetup(evaluations, context);
  registerEvaluationExecute(evaluations, context);
  registerExecutionCommands(executions, context);
};
