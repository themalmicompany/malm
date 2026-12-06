import { writeSync } from 'node:fs';
import type { ControllerScope } from '@malm/eval-contracts';
import { createTelemetry } from '../../../observability/telemetry.ts';

export const controllerTelemetry = createTelemetry({ serviceName: 'malm-execution-controller' });
type Phase =
  'runtime' | 'stop' | 'capture_queue' | 'collection' | 'upload' | 'verification' | 'release';
const bounds = [0.1, 0.5, 1, 5, 10, 30, 60, 120, 300, 900];
const phases = new Map<string, { count: number; sum: number; buckets: number[] }>();
const agents = new Map<string, 'task' | 'debrief'>();
const headroom = new Map<string, bigint>();
let failures = 0;

export const observeControllerHeadroom = (
  values: Record<
    'memory_available' | 'memory_reserved' | 'disk_available' | 'disk_required',
    bigint
  >,
) => {
  safe(() => {
    for (const [name, value] of Object.entries(values)) {
      headroom.set(name, value);
    }
  });
};

const safe = (work: () => void) => {
  try {
    work();
  } catch {
    failures++;
  }
};

export const observeControllerPhase = (
  phase: Phase,
  seconds: number,
  scope?: ControllerScope,
  outcome: 'completed' | 'failed' = 'completed',
) => {
  safe(() => {
    const key = `phase="${phase}",outcome="${outcome}"`;
    const value = phases.get(key) ?? { count: 0, sum: 0, buckets: bounds.map(() => 0) };
    value.count++;
    value.sum += seconds;
    bounds.forEach((bound, index) => {
      if (seconds <= bound) {
        value.buckets[index] = (value.buckets[index] ?? 0) + 1;
      }
    });
    phases.set(key, value);
    writeSync(
      process.stderr.fd,
      JSON.stringify({
        event: 'controller_phase_finished',
        timestamp: new Date().toISOString(),
        phase,
        outcome,
        duration_ms: seconds * 1000,
        ...(scope
          ? {
              execution_id: scope.execution_id,
              request_id: scope.request_id,
              trial_id: scope.trial_id,
              attempt: scope.attempt,
              controller_epoch: scope.controller_epoch,
            }
          : {}),
      }) + '\n',
    );
  });
};

export const measureControllerPhase = async <T>(
  phase: Phase,
  work: () => Promise<T>,
  scope?: ControllerScope,
) => {
  const started = performance.now();
  try {
    const result = await work();
    observeControllerPhase(phase, (performance.now() - started) / 1000, scope);
    return result;
  } catch (error) {
    observeControllerPhase(phase, (performance.now() - started) / 1000, scope, 'failed');
    throw error;
  }
};

export const observeControllerAgent = (
  scope: ControllerScope,
  phase: 'task' | 'debrief',
  active: boolean,
) => {
  safe(() => {
    const key = `${scope.execution_id}/${scope.trial_id}/${String(scope.attempt)}`;
    if (!active && !agents.has(key)) {
      return;
    }
    if (!active) {
      phase = agents.get(key) ?? phase;
    }
    if (active) {
      agents.set(key, phase);
    } else {
      agents.delete(key);
    }
    writeSync(
      process.stderr.fd,
      JSON.stringify({
        event: 'controller_agent_activity',
        timestamp: new Date().toISOString(),
        execution_id: scope.execution_id,
        request_id: scope.request_id,
        trial_id: scope.trial_id,
        attempt: scope.attempt,
        phase,
        active,
      }) + '\n',
    );
  });
};

export const controllerMetrics = () =>
  [
    '# TYPE malm_controller_phase_duration_seconds histogram',
    ...[...phases].flatMap(([labels, value]) => [
      ...bounds.map(
        (bound, index) =>
          `malm_controller_phase_duration_seconds_bucket{${labels},le="${String(bound)}"} ${String(value.buckets[index])}`,
      ),
      `malm_controller_phase_duration_seconds_bucket{${labels},le="+Inf"} ${String(value.count)}`,
      `malm_controller_phase_duration_seconds_count{${labels}} ${String(value.count)}`,
      `malm_controller_phase_duration_seconds_sum{${labels}} ${String(value.sum)}`,
    ]),
    '# TYPE malm_controller_observed_agents gauge',
    ...(['task', 'debrief'] as const).map(
      (phase) =>
        `malm_controller_observed_agents{phase="${phase}"} ${String([...agents.values()].filter((value) => value === phase).length)}`,
    ),
    `malm_controller_telemetry_failures_total ${String(failures)}`,
    ...[...headroom].map(
      ([resource, value]) =>
        `malm_controller_headroom_bytes{resource="${resource}"} ${String(value)}`,
    ),
    controllerTelemetry.operations.metrics(),
  ].join('\n') + '\n';
