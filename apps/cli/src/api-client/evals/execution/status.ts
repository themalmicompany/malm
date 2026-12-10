import type { kubernetesExecutionStatusSchema } from '@malm/eval-contracts';
import type { z } from 'zod';

type KubernetesStatus = z.infer<typeof kubernetesExecutionStatusSchema>;

const counted = (entries: Array<readonly [string, number]>): string =>
  entries
    .filter(([, count]) => count > 0)
    .map(([name, count]) => `${String(count)} ${name}`)
    .join(', ');

const settledTrials = (status: KubernetesStatus): number =>
  status.trials.completed + status.trials.failed + status.trials.cancelled;

const trialCounts = (status: KubernetesStatus): string =>
  counted([
    ['running', status.trials.running],
    ['requested', status.trials.requested],
    ['preparing', status.trials.preparing],
    ['queued', status.trials.queued],
    ['stopping', status.trials.stopping],
    ['finalizing', status.trials.finalizing],
    ['failed', status.trials.failed],
    ['cancelled', status.trials.cancelled],
    ['uncertain', status.trials.unknown],
  ]) || 'no active trials';

const reviewCounts = (status: KubernetesStatus): string | null => {
  const reviews = status.automatic_reviews;
  if (reviews.total === 0) {
    return null;
  }
  const pending = reviews.queued + reviews.requested;
  const notVerified = reviews.failed + reviews.cancelled;
  return [
    `${String(reviews.verified)}/${String(reviews.total)} reviews verified`,
    pending > 0 ? `${String(pending)} pending` : '',
    reviews.unknown > 0 ? `${String(reviews.unknown)} uncertain` : '',
    notVerified > 0 ? `${String(notVerified)} not verified` : '',
  ]
    .filter(Boolean)
    .join(', ');
};

// The capacity message already counts its trials; other waits name theirs after the message.
const waitText = (wait: NonNullable<KubernetesStatus['wait']>): string =>
  wait.code === 'machine_capacity'
    ? wait.message
    : `${wait.message} (${String(wait.trials)} trials)`;

const reportState = (report: KubernetesStatus['report']): string =>
  !report.ready
    ? 'Not ready'
    : report.status && report.status !== 'completed'
      ? `Ready · ${report.status}`
      : 'Ready';

export const kubernetesProgressLine = (status: KubernetesStatus): string => {
  return [
    `${status.stage}: ${String(settledTrials(status))}/${String(status.total)} trials done`,
    trialCounts(status),
    reviewCounts(status),
    status.wait ? waitText(status.wait) : null,
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');
};

export const failureCauseText = (cause: { code: string; message: string; next: string }) =>
  `${cause.code}: ${cause.message} Next: ${cause.next}`;

export const kubernetesStatusFields = (
  status: KubernetesStatus,
): Array<readonly [string, string]> => {
  const reviews = reviewCounts(status);
  return [
    ['Stage', status.stage],
    [
      'Trials',
      `${String(settledTrials(status))}/${String(status.total)} done · ${trialCounts(status)}`,
    ],
    ...(reviews ? [['Reviews', reviews] as const] : []),
    ['Report', reportState(status.report)],
    ...(status.wait ? [['Waiting', waitText(status.wait)] as const] : []),
    ...(status.preparation_failure
      ? [['Preparation failed', failureCauseText(status.preparation_failure)] as const]
      : []),
    ...(status.execution_failure
      ? [['Execution failed', failureCauseText(status.execution_failure)] as const]
      : []),
  ];
};
