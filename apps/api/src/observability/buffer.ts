import { createNoopMeter } from '@opentelemetry/api';

export const observeSpanBuffer = () => {
  let dropped = 0;
  const meter = createNoopMeter();
  meter.createCounter = (name) => ({
    add: (count, attributes) => {
      if (
        name === 'otel.sdk.processor.span.processed' &&
        attributes?.['error.type'] === 'queue_full'
      ) {
        dropped += count;
      }
    },
  });
  return {
    provider: { getMeter: () => meter },
    metrics: () =>
      dropped
        ? `# TYPE malm_telemetry_dropped_spans_total counter\nmalm_telemetry_dropped_spans_total ${String(dropped)}\n`
        : '',
  };
};
