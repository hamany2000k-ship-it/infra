/**
 * Contract tests for the ONE place Tracing reaches into an SDK internal:
 * `BatchSpanProcessor._finishedSpans`, read by `TracingObservation.getMetricsSnapshot()` for the
 * `spansBuffered` gauge (see `readBufferedCount`). The SDK exposes no public queue depth, so
 * this is a best-effort read — and the failure mode of a rename is SILENT (the gauge freezes at
 * 0 and `spansUnaccountedTotal` stops meaning anything). These tests turn that into a loud
 * failure the moment an `@opentelemetry/sdk-trace` upgrade changes the internal.
 */
import { SpanKind, TraceFlags } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import {
  BatchSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace';
import { TracingObservation } from './tracing.health.js';

/** An exporter that never completes — spans therefore stay queued/in flight, never "exported". */
class StalledExporter implements SpanExporter {
  export(): void {
    /* never calls back */
  }
  async shutdown(): Promise<void> {}
  async forceFlush(): Promise<void> {}
}

const sampledSpan = (n: number): ReadableSpan =>
  ({
    name: `span-${n}`,
    kind: SpanKind.INTERNAL,
    spanContext: () => ({
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: `b7ad6b71692033${String(10 + n)}`,
      traceFlags: TraceFlags.SAMPLED,
    }),
  }) as unknown as ReadableSpan;

describe('sdk-trace contract — BatchSpanProcessor internals Tracing reads', () => {
  it('keeps queued spans in `_finishedSpans` (an array) until the next batch is exported', async () => {
    const processor = new BatchSpanProcessor({
      exporter: new StalledExporter(),
      // A long delay + a large batch: nothing is exported during the test.
      scheduledDelayMillis: 600_000,
      maxExportBatchSize: 512,
      maxQueueSize: 2048,
    });
    try {
      processor.onEnd(sampledSpan(1));
      processor.onEnd(sampledSpan(2));
      const internal = processor as unknown as { _finishedSpans?: unknown };
      expect(Array.isArray(internal._finishedSpans)).toBe(true);
      expect((internal._finishedSpans as unknown[]).length).toBe(2);
    } finally {
      // shutdown() flushes through the stalled exporter's timeout path; do not await indefinitely.
      void processor.shutdown().catch(() => undefined);
    }
  });

  it('surfaces the queue depth as `spansBuffered` in the metrics snapshot', () => {
    const processor = new BatchSpanProcessor({
      exporter: new StalledExporter(),
      scheduledDelayMillis: 600_000,
    });
    try {
      const observation = new TracingObservation();
      observation.attachBatchProcessor(processor);
      expect(observation.getMetricsSnapshot().spansBuffered).toBe(0);
      processor.onEnd(sampledSpan(3));
      expect(observation.getMetricsSnapshot().spansBuffered).toBe(1);
    } finally {
      void processor.shutdown().catch(() => undefined);
    }
  });

  it('spansUnaccountedTotal reveals a span that is neither exported, failed nor queued', () => {
    const observation = new TracingObservation();
    observation.incSpansEnded();
    observation.incSpansEnded();
    observation.recordExportResult({ code: ExportResultCode.SUCCESS }, 1);
    // 2 ended − 1 exported − 0 dropped − 0 buffered (no processor attached) = 1 unaccounted
    expect(observation.getMetricsSnapshot().spansUnaccountedTotal).toBe(1);
  });
});
