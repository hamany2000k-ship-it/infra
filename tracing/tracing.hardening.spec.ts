import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { context as otelContext, propagation, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { getTraceContext, runWithContext } from './tracing.context.js';
import {
  deriveContext,
  recordSpanError,
  runAsBoundary,
  startSpan,
} from './tracing.propagation.js';

const ZERO_TRACE = '00000000000000000000000000000000';

describe('with NO SDK registered (disabled / misconfigured / dev)', () => {
  it('runAsBoundary never stamps an all-zero traceId or spanId on the context', () => {
    const ctx = runAsBoundary('job', { correlationId: 'corr-1' }, 'msg-1', () =>
      getTraceContext(),
    );
    expect(ctx).toBeDefined();
    expect(ctx?.traceId).toBeUndefined();
    expect(ctx?.spanId).toBeUndefined();
    expect(ctx?.correlationId).toBe('corr-1');
    expect(ctx?.causationId).toBe('msg-1');
    expect(JSON.stringify(ctx)).not.toContain(ZERO_TRACE);
  });

  it('startSpan and recordSpanError are harmless no-ops', () => {
    expect(startSpan('x', () => 42)).toBe(42);
    expect(() => recordSpanError(new Error('x'))).not.toThrow();
  });
});

describe('causationId from an untrusted carrier (HTTP case)', () => {
  it('drops a hostile 100 000-character value instead of copying it into every log line', () => {
    const ctx = deriveContext({ causationId: 'x'.repeat(100_000) });
    expect(ctx.causationId).toBeUndefined();
  });

  it.each(['line1\nline2', 'a b', '<script>', ''])('drops %j', (bad) => {
    expect(deriveContext({ causationId: bad }).causationId).toBeUndefined();
  });

  it('keeps a well-formed value', () => {
    expect(deriveContext({ causationId: 'evt_123.ok-1' }).causationId).toBe(
      'evt_123.ok-1',
    );
  });
});

describe('with a real provider', () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });

  beforeAll(() => {
    const cm = new AsyncLocalStorageContextManager().enable();
    otelContext.setGlobalContextManager(cm);
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    trace.setGlobalTracerProvider(provider);
  });
  afterAll(async () => {
    await provider.shutdown();
    trace.disable();
    propagation.disable();
    otelContext.disable();
  });
  beforeEach(() => exporter.reset());

  it('startSpan re-binds the ALS context so logs inside the child point at the CHILD span', () => {
    const outer = {
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      correlationId: 'corr',
    };
    const seen = runWithContext(outer, () =>
      startSpan('child', () => getTraceContext()),
    );
    const child = exporter.getFinishedSpans()[0]!;
    expect(seen?.spanId).toBe(child.spanContext().spanId);
    expect(seen?.traceId).toBe(child.spanContext().traceId);
    expect(seen?.correlationId).toBe('corr');
  });

  it('records a BOUNDED exception on failure (message and stack are clipped)', () => {
    const err = new Error('m'.repeat(5_000));
    expect(() =>
      startSpan('failing', () => {
        throw err;
      }),
    ).toThrow(err);
    const event = exporter
      .getFinishedSpans()[0]!
      .events.find((e) => e.name === 'exception')!;
    expect(String(event.attributes?.['exception.message']).length).toBeLessThan(
      1_100,
    );
  });

  it('runAsBoundary still stamps REAL ids when a provider exists', () => {
    const ctx = runAsBoundary('job', undefined, undefined, () =>
      getTraceContext(),
    );
    expect(ctx?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(ctx?.traceId).not.toBe(ZERO_TRACE);
  });
});
