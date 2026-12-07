import { CliError, cliErrors } from '../../errors.ts';
import type { Command } from 'commander';
import type { z } from 'zod';
import type { evaluationListQuerySchema } from '@malm/eval-contracts';
import type { accountOptionsSchema } from '../account.schema.ts';
import { accountOptionArguments, loadAccount } from '../account.ts';
import { apiClientError } from '../client.ts';
import { listEvaluations } from './list.ts';
import { printProgress, printResult, shellArgument, type OutputMode } from '../../presentation.ts';
import { initializeEvaluation } from './setup/initialize.ts';
import { setupEvaluation } from './setup/setup.ts';
import { setupOptionsSchema } from './setup/setup.schema.ts';
import { readDefinition } from './setup/definition.ts';
import { executeEvaluation } from './submission/execute.ts';
import type { executeOptionsSchema } from './submission/submission.schema.ts';
import {
  cancelExecution,
  executionHistory,
  executionReadError,
  executionSummary,
  readExecution,
} from './execution/access.ts';
import { watchExecution } from './execution/watch.ts';
import {
  kubernetesProgressLine,
  kubernetesStatusFields,
  preparationFailureText,
} from './execution/status.ts';
import { executionIdsSchema } from './execution/execution.schema.ts';
import type { watchOptionsSchema } from './execution/execution.schema.ts';
import { readResults, downloadEvidence } from './results/results.ts';
import type { resultOptionsSchema, downloadOptionsSchema } from './results/results.schema.ts';
import { setupAfterSkillRepair, skillsInstalledNotice } from '../management/lifecycle.ts';
import { resolve } from 'node:path';
import { registerSavedExecutionActions } from './saved/commands.ts';
import { registerAnalysisCommands } from './analysis/commands.ts';
import { registerExecutionHistory } from './history/commands.ts';
import { executionListOptionsSchema } from './history/options.schema.ts';
import { sweepTerminalPlanSecrets } from './submission/plan-secret.ts';

const evaluationIdOptionsSchema = executionIdsSchema.pick({ evaluation: true });

export const registerEvaluationCommands = (
  program: Command,
  account: () => z.infer<typeof accountOptionsSchema>,
  mode: () => OutputMode,
  packageRoot: string,
) => {
  const evaluations = program
    .command('eval')
    .description('Configure, submit and inspect server evaluations');
  const executions = program
    .command('execution')
    .description('Watch, grade, review and retrieve server executions');
  const analyses = program
    .command('analysis')
    .description('Start, read and cancel advisory analyses');
  // Clean up plan Secrets whose execution already ended, after the commands that start or end one.
  const sweepAfter = async () => {
    await sweepTerminalPlanSecrets(account()).catch(() => undefined);
  };
  registerSavedExecutionActions(executions, account, mode);
  registerExecutionHistory(executions, account, mode);
  registerAnalysisCommands(analyses, account, mode);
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
          `${evaluation.name.replace(/\p{Cc}/gu, ' ')} · revision ${String(evaluation.revision)}`,
        ]),
        ...(page.next_cursor
          ? { next: `Continue with malm eval list --cursor ${page.next_cursor}.` }
          : {}),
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
  evaluations
    .command('setup')
    .description('Create a local starter or synchronize reviewed configuration and explicit inputs')
    .option(
      '--init',
      'Create an offline starter template and project Skills; never overwrite or upload',
    )
    .option(
      '--config <file>',
      'Configuration file (default: ./eval.json); its name is authoritative',
    )
    .option(
      '--input <path>',
      'Input-relative file to upload; repeat for each file',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .option(
      '--input-manifest <file>',
      'JSON file with {files: [...]}; entries are relative to eval.json, manifest path to cwd',
    )
    .option(
      '--refresh-connections',
      'Explicitly bind the draft to current versions of its named connections',
    )
    .option('--evaluation <id>', 'Update this server evaluation or recover an uncertain creation')
    .option('--resume', 'Resume the original unfinished setup with unchanged inputs')
    .action(async (query: z.input<typeof setupOptionsSchema>) => {
      const parsed = setupOptionsSchema.safeParse(query);
      if (!parsed.success) {
        throw new CliError({
          code: 'SETUP_OPTIONS_INVALID',
          message:
            'Use --init with only an optional --config path, or normal setup with either --input or --input-manifest and the appropriate recovery flags.',
          hint: 'Run malm eval setup --help and choose initialization or synchronization.',
        });
      }
      const options = parsed.data;
      if (options.init) {
        const draft = await initializeEvaluation(packageRoot, options.config, account());
        printProgress(mode(), skillsInstalledNotice);
        printResult(draft, mode(), {
          title: 'Local evaluation draft created',
          fields: [
            ['Configuration', draft.config_path],
            ['Server access', 'Not checked'],
            ['Execution', 'Not submitted'],
          ],
          next: [
            ...draft.review,
            draft.account_setup.instructions,
            ...(draft.next_action
              ? [`Verify access: ${draft.next_action.argv.map(shellArgument).join(' ')}.`]
              : []),
            `After access is verified and the draft is reviewed: ${draft.setup_action.argv.map(shellArgument).join(' ')}.`,
          ].join('\n'),
        });
        return;
      }
      const result = await setupAfterSkillRepair(
        packageRoot,
        resolve(query.config ?? 'eval.json'),
        () => setupEvaluation(account(), query, mode() === 'human'),
        account(),
      );
      printProgress(mode(), skillsInstalledNotice);
      printResult(result, mode(), {
        title: 'Configuration and inputs synchronized',
        fields: [
          ['Evaluation', result.evaluation_id],
          ['Revision', String(result.revision)],
          ['Inputs', String(result.files.length)],
          ...(result.connection_requirements
            ? [
                [
                  'Connections',
                  result.connection_requirements
                    .map((item) => `${item.name}: ${item.check_status}`)
                    .join('; '),
                ] as const,
              ]
            : []),
        ],
        next: `Preview with ${['malm', ...(await accountOptionArguments(account())), 'eval', 'execute', '--evaluation', result.evaluation_id, '--dry-run'].map(shellArgument).join(' ')}. Live model access and capacity are not verified by setup.`,
      });
    });
  evaluations
    .command('execute')
    .hook('postAction', sweepAfter)
    .description('Submit one durable server execution; does not wait or run locally')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .option('--dry-run', 'Preview the saved revision without creating an execution or receipt')
    .option(
      '--trial <id>',
      'Select this configured trial; repeat for more',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .option('--receipt <file>', 'New private submission receipt destination')
    .option('--resume <file>', 'Reuse this saved request after an uncertain response')
    .option(
      '--claude-plan [profile]',
      'Use a connected Claude plan profile; requires a local Malm server (default: default)',
    )
    .action(async (query: z.input<typeof executeOptionsSchema>) => {
      const result = await executeEvaluation(account(), query);
      printResult(
        'execution' in result
          ? { ...result, execution: executionSummary(result.execution) }
          : result,
        mode(),
        {
          title: 'execution' in result ? 'Execution accepted' : 'Execution preview',
          fields: [
            ['Evaluation', query.evaluation],
            ...('execution' in result
              ? [
                  ['Execution', result.execution.id] as const,
                  ['Request', result.execution.work_request.request_id] as const,
                ]
              : [
                  ['Trials', String(result.trial_count ?? result.trials.length)] as const,
                  [
                    result.selection_manifest ? 'Policy concurrency ceiling' : 'Concurrency',
                    String(
                      result.effective_concurrency ??
                        result.task_enforcement?.effective_concurrency ??
                        'unavailable',
                    ),
                  ] as const,
                  [
                    result.selection_manifest ? 'Trial runtime allowance' : 'Execution limits',
                    `${String(result.resources.cpu_millis)}m CPU · ${String(result.resources.memory_mib)} MiB RAM · ${String(result.resources.disk_mib)} MiB disk · ${String(result.resources.pids)} processes`,
                  ] as const,
                  [
                    'Per-trial limits',
                    result.task_enforcement
                      ? `${String(result.task_enforcement.main.cpu_millis)}m CPU · ${String(result.task_enforcement.main.memory_mib)} MiB RAM · ${String(result.task_enforcement.main.pids)} processes`
                      : 'Unavailable; resolve the profile blocker before submitting.',
                  ] as const,
                  [
                    'Model allowance',
                    result.allowance_basis.token_basis === 'uncapped'
                      ? 'No per-trial model call or token cap; cost unknown'
                      : `${String(result.allowance_basis.model_calls_per_trial)} calls / ${String(result.allowance_basis.model_token_units_per_trial)} conservative token units per trial; cost unknown`,
                  ] as const,
                  [
                    'Models served',
                    result.gateway_models?.join(', ') ?? 'Not declared by this server',
                  ] as const,
                  [
                    'Timeouts',
                    `Preparation ${result.preparation_timeout_seconds === 0 ? 'no fixed deadline' : `${String(result.preparation_timeout_seconds)}s`} · task execution ${result.resources.timeout_seconds === 0 ? 'no fixed deadline' : `${String(result.resources.timeout_seconds)}s`}`,
                  ] as const,
                  [
                    'References',
                    result.credentials.length
                      ? result.credentials
                          .slice(0, 8)
                          .map(
                            (item) =>
                              `${item.reference}: ${item.source === 'operator_model_gateway' ? 'operator gateway, unchecked' : !item.configured ? 'missing' : !item.enabled ? 'disabled' : 'configured, delivery unchecked'}`,
                          )
                          .join('; ') +
                        (result.credentials.length > 8 ? '; see --json for all references' : '')
                      : 'None',
                  ] as const,
                  [
                    'Live access',
                    'Credentials, provider balance and destination authorization not checked',
                  ] as const,
                  [
                    'Blockers',
                    result.blockers.length
                      ? result.blockers.map((item) => item.message).join('; ')
                      : 'No known policy blockers; live access is not checked',
                  ] as const,
                ]),
          ],
          ...(result.next_action && result.receipt_path
            ? {
                next: `${result.next_action.argv.map(shellArgument).join(' ')}. Keep receipt: ${shellArgument(result.receipt_path)}`,
              }
            : {}),
        },
      );
    });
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
        ...(result.next_cursor
          ? {
              next: `malm execution list --evaluation ${id} --limit ${String(result.limit)} --cursor ${result.next_cursor}`,
            }
          : {}),
      });
    });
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
  executions
    .command('watch')
    .hook('postAction', sweepAfter)
    .description('Watch execution and verify required grades before reporting success')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .requiredOption('--execution <id>', 'Execution ID')
    .option('--request <id>', 'Observe this exact action request; refuse another request')
    .option('--once', 'Read status once without waiting')
    .option('--details', 'Include the full immutable execution configuration')
    .option('--interval <seconds>', 'Polling interval from 1 to 30 seconds', '2')
    .option('--timeout <seconds>', 'Optional observation deadline in seconds')
    .action(async (query: z.input<typeof watchOptionsSchema>) => {
      const controller = new AbortController();
      const interrupt = () => {
        controller.abort();
      };
      process.once('SIGINT', interrupt);
      try {
        let previous = '';
        let lastPrintedAt = 0;
        const result = await watchExecution(account(), query, controller.signal, (execution) => {
          if (execution.kubernetes_status) {
            const update = kubernetesProgressLine(execution.kubernetes_status);
            if (
              mode() === 'human' &&
              (previous !== update || Date.now() - lastPrintedAt >= 60000)
            ) {
              process.stderr.write(update + '\n');
              previous = update;
              lastPrintedAt = Date.now();
            }
            return;
          }
          if (execution.progress) {
            const progress = execution.progress;
            const update = `${execution.status}: ${String(progress.running)} running, ${String(progress.queued)} queued, ${String(progress.finalizing)} finalizing, ${String(progress.completed)}/${String(progress.total)} completed, ${String(progress.unknown)} uncertain.${progress.wait ? ` ${progress.wait.message}` : ''}`;
            if (
              mode() === 'human' &&
              (previous !== update || Date.now() - lastPrintedAt >= 60000)
            ) {
              process.stderr.write(update + '\n');
              previous = update;
              lastPrintedAt = Date.now();
            }
            return;
          }
          const progress = execution.observation?.progress;
          const key = JSON.stringify([
            execution.status,
            progress?.stage,
            execution.observation?.failure?.code,
            execution.observation?.release,
          ]);
          if (mode() === 'human' && (previous !== key || Date.now() - lastPrintedAt >= 60000)) {
            const elapsed =
              progress && execution.status === 'preparing'
                ? ` · ${String(Math.max(0, Math.floor((Date.now() - Date.parse(progress.started_at)) / 1000)))}s in stage`
                : '';
            process.stderr.write(
              `${execution.status}${progress ? ` · preparation: ${progress.stage}` : ''}${elapsed}\n`,
            );
            previous = key;
            lastPrintedAt = Date.now();
          }
        });
        printResult(result.data, mode(), {
          title: result.data.observation.message,
          tone:
            ['unknown', 'timeout', 'interrupted', 'action_changed'].includes(
              result.data.observation.reason,
            ) || ['failed', 'cancelled'].includes(result.data.execution?.status ?? '')
              ? 'warning'
              : 'info',
          fields: [
            ['Status', result.data.execution?.status ?? 'Not read'],
            ...(result.data.execution?.kubernetes_status
              ? kubernetesStatusFields(result.data.execution.kubernetes_status)
              : []),
            ['Observation', result.data.observation.reason],
            ['Resource release', result.data.observation.resource_release],
            ...(!result.data.execution?.kubernetes_status && result.data.execution?.progress?.wait
              ? [['Waiting', result.data.execution.progress.wait.message] as const]
              : []),
            ['Grading', result.data.observation.grading],
            ...(result.data.execution?.observation?.progress
              ? [
                  ['Preparation', result.data.execution.observation.progress.stage] as const,
                  [
                    'Stage elapsed',
                    `${String(Math.max(0, Math.floor((Date.now() - Date.parse(result.data.execution.observation.progress.started_at)) / 1000)))}s`,
                  ] as const,
                ]
              : []),
            ...(result.data.execution?.observation?.failure
              ? [['Cause', result.data.execution.observation.failure.message] as const]
              : []),
          ],
          next: result.data.observation.next_action.argv.map(shellArgument).join(' '),
        });
        process.exitCode = result.exitCode;
      } finally {
        process.removeListener('SIGINT', interrupt);
      }
    });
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
  executions
    .command('results')
    .description('Read verified grades; completed execution alone is not a passing result')
    .requiredOption('--evaluation <id>', 'Evaluation ID')
    .requiredOption('--execution <id>', 'Execution ID')
    .option('--check', 'CI verdict: 0 passed, 2 failed checks, 3 incomplete or failed execution')
    .option('--timeout <seconds>', 'Optional whole-read deadline in seconds')
    .action(async (query: z.input<typeof resultOptionsSchema>) => {
      const result = await readResults(account(), query);
      const observation = 'observation' in result.data ? result.data.observation : undefined;
      const trialFailures =
        'trial_failures' in result.data ? result.data.trial_failures : undefined;
      const preparationFailure =
        'preparation_failure' in result.data ? result.data.preparation_failure : undefined;
      printResult(result.data, mode(), {
        title: result.data.message ?? 'Verified execution results',
        ...(result.data.next_action
          ? { next: result.data.next_action.argv.map(shellArgument).join(' ') }
          : {}),
        fields: [
          ['Status', result.data.status],
          ['Verdict', result.data.verdict],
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
          ...(result.data.result_source
            ? [
                [
                  'Evidence',
                  result.data.result_source.current
                    ? 'Current grading result'
                    : 'Previous verified result',
                ] as const,
                ['Source request', result.data.result_source.request_id] as const,
                [
                  'Report revision',
                  result.data.result_source.report_revision ?? 'No fresh grading report',
                ] as const,
              ]
            : []),
          ['Evidence capture', observation?.capture ?? 'Unverified'],
          ['Resource release', observation?.release ?? 'Unverified'],
          ...(observation?.failure ? [['Cause', observation.failure.message] as const] : []),
        ],
      });
      process.exitCode = result.exitCode;
    });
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
        fields: [
          ['Output', result.output],
          ['Files', String(result.files)],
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
                  result.result_source.current
                    ? 'Current grading result'
                    : 'Previous verified result',
                ] as const,
                ['Source request', result.result_source.request_id] as const,
              ]
            : []),
        ],
        next: 'Keep the completed download receipt with these files. A partial transfer must use a fresh output directory.',
      });
    });
};
