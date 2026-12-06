import { writeSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { SpanStatusCode } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';
import type { z } from 'zod';
import { dependencyErrorSchema } from '@malm/contracts';
import type { dependencyOperationSchema, dependencyOutcomeSchema } from '@malm/contracts';

export const createOperationTelemetry = (
  startSpan: (operation: z.infer<typeof dependencyOperationSchema>) => Span,
  serviceName: string,
  log: (line: string) => void = (line) => {
    if (writeSync(process.stderr.fd, line) !== Buffer.byteLength(line)) {
      throw new Error('Dependency log write was incomplete.');
    }
  },
) => {
  const observations = new Map<string, { count: number; seconds: number }>();
  let failures = 0,
    droppedLogs = 0;
  const safe = (work: () => void) => {
    try {
      work();
    } catch {
      failures++;
    }
  };
  const start = (operation: z.infer<typeof dependencyOperationSchema>) => {
    const started = performance.now();
    let span: Span | undefined,
      finished = false;
    safe(() => {
      span = startSpan(operation);
    });
    const finish = (error?: Error, aborted = false) => {
      if (finished) {
        return;
      }
      finished = true;
      let outcome: z.infer<typeof dependencyOutcomeSchema> = error
        ? 'failed'
        : aborted
          ? 'aborted'
          : 'completed';
      safe(() => {
        const parsed = dependencyErrorSchema.safeParse(error);
        if (parsed.success) {
          outcome = parsed.data.code;
        } else if (error?.name === 'AbortError') {
          outcome = 'aborted';
        }
      });
      const duration = Math.max(0, performance.now() - started);
      safe(() => {
        const key = `operation="${operation}",outcome="${outcome}"`;
        const observation = observations.get(key) ?? { count: 0, seconds: 0 };
        observation.count++;
        observation.seconds += duration / 1000;
        observations.set(key, observation);
      });
      safe(() => {
        span?.setAttributes({ 'malm.operation': operation, 'malm.outcome': outcome });
        if (outcome !== 'completed') {
          span?.setStatus({ code: SpanStatusCode.ERROR });
        }
      });
      safe(() => {
        const context = span?.spanContext();
        try {
          log(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              severity: outcome === 'completed' ? 'INFO' : 'ERROR',
              event: 'dependency_operation_finished',
              service_name: serviceName,
              operation,
              outcome,
              duration_ms: duration,
              ...(context ? { trace_id: context.traceId, span_id: context.spanId } : {}),
            }) + '\n',
          );
        } catch {
          droppedLogs++;
        }
      });
      safe(() => {
        span?.end();
      });
    };
    const watch = <T extends Readable>(body: T): T => {
      safe(() => {
        const ended = () => {
            finish();
          },
          errored = (error: Error) => {
            finish(error);
          },
          closed = () => {
            finish(body.errored ?? undefined, !body.readableEnded);
          };
        body.once('end', ended);
        body.once('error', errored);
        body.once('close', () => {
          closed();
          body.off('end', ended);
          body.off('error', errored);
        });
        if (body.readableEnded) {
          ended();
        } else if (body.destroyed) {
          closed();
        }
      });
      return body;
    };
    return { finish, watch };
  };
  return {
    start,
    run: async <T>(
      operation: z.infer<typeof dependencyOperationSchema>,
      work: () => Promise<T>,
    ) => {
      const observation = start(operation);
      try {
        const result = await work();
        observation.finish();
        return result;
      } catch (error) {
        observation.finish(error instanceof Error ? error : new Error());
        throw error;
      }
    },
    stream: async <T extends Readable>(
      operation: z.infer<typeof dependencyOperationSchema>,
      work: () => Promise<T>,
    ) => {
      const observation = start(operation);
      try {
        return observation.watch(await work());
      } catch (error) {
        observation.finish(error instanceof Error ? error : new Error());
        throw error;
      }
    },
    metrics: () =>
      !observations.size && !failures && !droppedLogs
        ? ''
        : '# TYPE malm_dependency_operations_total counter\n' +
          [...observations]
            .map(
              ([labels, value]) =>
                `malm_dependency_operations_total{${labels}} ${String(value.count)}`,
            )
            .join('\n') +
          '\n' +
          '# TYPE malm_dependency_operation_duration_seconds summary\n' +
          [...observations]
            .map(
              ([labels, value]) =>
                `malm_dependency_operation_duration_seconds_count{${labels}} ${String(value.count)}\nmalm_dependency_operation_duration_seconds_sum{${labels}} ${String(value.seconds)}`,
            )
            .join('\n') +
          '\n' +
          `# TYPE malm_dependency_logs_dropped_total counter\nmalm_dependency_logs_dropped_total ${String(droppedLogs)}\n` +
          `# TYPE malm_dependency_telemetry_failures_total counter\nmalm_dependency_telemetry_failures_total ${String(failures)}\n`,
  };
};
