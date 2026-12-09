import type { Command } from 'commander';
import type { z } from 'zod';
import { printResult, shellArgument } from '../../presentation.ts';
import { watchExecution } from './execution/watch.ts';
import { kubernetesProgressLine, kubernetesStatusFields } from './execution/status.ts';
import type { watchOptionsSchema } from './execution/execution.schema.ts';
import type { EvaluationCommandContext } from './command-context.ts';

type WatchedExecution = Parameters<
  NonNullable<NonNullable<Parameters<typeof watchExecution>[2]>['onUpdate']>
>[0];
type WatchData = Awaited<ReturnType<typeof watchExecution>>['data'];

const secondsSince = (startedAt: string) =>
  String(Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000)));

const observationKey = (execution: WatchedExecution) =>
  JSON.stringify([
    execution.status,
    execution.observation?.progress?.stage,
    execution.observation?.failure?.code,
    execution.observation?.release,
  ]);

const observationUpdate = (execution: WatchedExecution) => {
  const progress = execution.observation?.progress;
  const elapsed =
    progress && execution.status === 'preparing'
      ? ` · ${secondsSince(progress.started_at)}s in stage`
      : '';
  return {
    key: observationKey(execution),
    line: `${execution.status}${progress ? ` · preparation: ${progress.stage}` : ''}${elapsed}`,
  };
};

/** One progress line per state change; `key` decides when the state changed. */
const progressUpdate = (execution: WatchedExecution) => {
  if (execution.kubernetes_status) {
    const line = kubernetesProgressLine(execution.kubernetes_status);
    return { key: line, line };
  }
  if (execution.progress) {
    const progress = execution.progress;
    const line = `${execution.status}: ${String(progress.running)} running, ${String(progress.queued)} queued, ${String(progress.finalizing)} finalizing, ${String(progress.completed)}/${String(progress.total)} completed, ${String(progress.unknown)} uncertain.${progress.wait ? ` ${progress.wait.message}` : ''}`;
    return { key: line, line };
  }
  return observationUpdate(execution);
};

const watchTone = (data: WatchData) =>
  ['unknown', 'timeout', 'interrupted', 'action_changed'].includes(data.observation.reason) ||
  ['failed', 'cancelled'].includes(data.execution?.status ?? '')
    ? 'warning'
    : 'info';

const watchKubernetesFields = (data: WatchData) =>
  data.execution?.kubernetes_status ? kubernetesStatusFields(data.execution.kubernetes_status) : [];

const watchWaitFields = (data: WatchData) =>
  !data.execution?.kubernetes_status && data.execution?.progress?.wait
    ? [['Waiting', data.execution.progress.wait.message] as const]
    : [];

const watchStateFields = (data: WatchData) => [
  ['Status', data.execution?.status ?? 'Not read'] as const,
  ...watchKubernetesFields(data),
  ['Observation', data.observation.reason] as const,
  ['Resource release', data.observation.resource_release] as const,
  ...watchWaitFields(data),
  ['Grading', data.observation.grading] as const,
];

const watchPreparationFields = (data: WatchData) => [
  ...(data.execution?.observation?.progress
    ? [
        ['Preparation', data.execution.observation.progress.stage] as const,
        [
          'Stage elapsed',
          `${secondsSince(data.execution.observation.progress.started_at)}s`,
        ] as const,
      ]
    : []),
  ...(data.execution?.observation?.failure
    ? [['Cause', data.execution.observation.failure.message] as const]
    : []),
];

export const registerExecutionWatch = (
  executions: Command,
  { account, mode, sweepAfter }: EvaluationCommandContext,
) => {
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
        const result = await watchExecution(account(), query, {
          signal: controller.signal,
          onUpdate: (execution) => {
            const { key, line } = progressUpdate(execution);
            if (mode() === 'human' && (previous !== key || Date.now() - lastPrintedAt >= 60000)) {
              process.stderr.write(line + '\n');
              previous = key;
              lastPrintedAt = Date.now();
            }
          },
        });
        printResult(result.data, mode(), {
          title: result.data.observation.message,
          tone: watchTone(result.data),
          fields: [...watchStateFields(result.data), ...watchPreparationFields(result.data)],
          next: result.data.observation.next_action.argv.map(shellArgument).join(' '),
        });
        process.exitCode = result.exitCode;
      } finally {
        process.removeListener('SIGINT', interrupt);
      }
    });
};
