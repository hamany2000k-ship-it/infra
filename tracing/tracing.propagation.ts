/**
 * Owns deriveContext()/runAsBoundary()/injectContext()/startSpan() — §8.0's
 * branching rule, span creation/linking/ending, and the
 * correlationId/causationId resolution logic (§4.1, §8, §8.6). Calls into
 * tracing.context.ts for the actual ALS read/bind, never duplicates it.
 *
 * Tracing never throws its own errors to callers (§4.1, §10) — every function
 * here either returns a safe value or degrades silently. The one thing this
 * does NOT cover: a caller-supplied `fn` that itself throws propagates that
 * exception completely unchanged to fn's own caller, after the context/span
 * this file created is still correctly restored/ended first.
 */
import { randomUUID } from 'node:crypto';
import {
  context as otelContext,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Span,
  type SpanContext,
} from '@opentelemetry/api';
import { getTraceContext, runWithContext } from './tracing.context.js';
import type { TraceCarrier, TraceContext } from './tracing.port.js';

const TRACER_NAME = 'infrastructure/tracing';

// ─────────────────────────────────────────────────────────────────────────────
// §8.6 — input sanitization for every externally-sourced identifier
// ─────────────────────────────────────────────────────────────────────────────
const ID_PATTERN = /^[A-Za-z0-9\-_.]{1,128}$/;

function sanitizeId(value: unknown): string | undefined {
  return typeof value === 'string' && ID_PATTERN.test(value)
    ? value
    : undefined;
}

/** correlationId: a value that fails sanitization is treated exactly like a
 *  missing one — a fresh id is generated instead, silently (§8.6). */
function resolveCorrelationId(candidate: unknown): string {
  return sanitizeId(candidate) ?? randomUUID();
}

/**
 * causationId: when currentMessageId is supplied, it unconditionally
 * overwrites carrier.causationId — sanitized, and on failure set to
 * `undefined`, never replaced with a generated value, because unlike
 * correlationId there is no concept of "a fresh causationId" (§8.6). When
 * currentMessageId is omitted entirely (the HTTP case, §8.1; a cron tick,
 * §8.4), falls through to carrier.causationId unchanged.
 */
function resolveCausationId(
  currentMessageId: string | undefined,
  carrierCausationId: unknown,
): string | undefined {
  // Both branches are sanitised: the carrier value is attacker-controlled on
  // the HTTP path (§8.6) and would otherwise be copied, unbounded, into every
  // log line and Sentry tag written inside the request.
  return sanitizeId(
    currentMessageId !== undefined ? currentMessageId : carrierCausationId,
  );
}

function freeze(ctx: TraceContext): TraceContext {
  return Object.freeze({ ...ctx });
}

function isPromiseLike<T>(value: T): value is T & PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as unknown as PromiseLike<unknown>).then === 'function'
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Failure recording — bounded, never throws
// ─────────────────────────────────────────────────────────────────────────────
const MAX_EXCEPTION_MESSAGE_CHARS = 1_024;
const MAX_EXCEPTION_STACK_CHARS = 8_192;

const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, max)}…[truncated]` : value;

/** Error text can carry user data or credentials, and Tracing sits below the
 *  Logger's redactor (it may not import it — dependency direction). So the
 *  recorded text is length-bounded here, and PII scrubbing of span attributes
 *  belongs to the OpenTelemetry Collector's redaction/transform processor. */
function toRecordableException(error: unknown): {
  name: string;
  message: string;
  stack?: string;
} {
  if (error instanceof Error) {
    const out: { name: string; message: string; stack?: string } = {
      name: clip(error.name, 128),
      message: clip(error.message, MAX_EXCEPTION_MESSAGE_CHARS),
    };
    if (typeof error.stack === 'string') {
      out.stack = clip(error.stack, MAX_EXCEPTION_STACK_CHARS);
    }
    return out;
  }
  return {
    name: 'NonError',
    message: clip(String(error), MAX_EXCEPTION_MESSAGE_CHARS),
  };
}

function failSpan(span: Span, error: unknown): void {
  try {
    const exception = toRecordableException(error);
    span.recordException(exception);
    span.setStatus({ code: SpanStatusCode.ERROR, message: exception.message });
  } catch {
    /* tracing never throws to its callers */
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// §8.0 — the one branching rule every boundary shares
// ─────────────────────────────────────────────────────────────────────────────

/** True only when a live, valid OTel span is already active right now —
 *  checked via OTel's own API, per §8.0, never Tracing's own ALS state. */
function hasActiveSpan(): Span | undefined {
  const active = trace.getActiveSpan();
  return active && trace.isSpanContextValid(active.spanContext())
    ? active
    : undefined;
}

/** §8.0 case 2: extracts a SpanContext to link to from carrier.traceparent,
 *  via OTel's own registered propagator (never a hand-rolled parser) — a
 *  malformed or unparseable value degrades to `undefined` (case 3), never
 *  throws. */
function extractLinkedSpanContext(
  carrier: Partial<TraceCarrier> | undefined,
): SpanContext | undefined {
  if (!carrier?.traceparent) return undefined;
  try {
    const headers: Record<string, string> = {
      traceparent: carrier.traceparent,
    };
    if (carrier.tracestate) headers.tracestate = carrier.tracestate;
    const extracted = propagation.extract(ROOT_CONTEXT, headers);
    const spanContext = trace.getSpanContext(extracted);
    return spanContext && trace.isSpanContextValid(spanContext)
      ? spanContext
      : undefined;
  } catch {
    return undefined;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API — §4.1
// ─────────────────────────────────────────────────────────────────────────────

/**
 * ID-resolution only — never creates or activates a span (§4.1). Used
 * directly, on its own, only at the HTTP boundary (§8.1), where
 * instrumentation-http has already created and activated the span this reads.
 */
export function deriveContext(
  carrier: Partial<TraceCarrier> = {},
  currentMessageId?: string,
): TraceContext {
  try {
    const correlationId = resolveCorrelationId(carrier.correlationId);
    const causationId = resolveCausationId(
      currentMessageId,
      carrier.causationId,
    );
    const active = hasActiveSpan();
    if (active) {
      const spanContext = active.spanContext();
      return freeze({
        traceId: spanContext.traceId,
        spanId: spanContext.spanId,
        correlationId,
        causationId,
      });
    }
    return freeze({ correlationId, causationId });
  } catch {
    // Never throws on Tracing's own account, even given a garbage carrier (§4.1).
    return freeze({ correlationId: randomUUID() });
  }
}

/**
 * The atomic, safe-to-call-anywhere operation for an async-messaging boundary
 * (§4.1, §8.2, §8.3, §8.5). Branches on §8.0's active-span check itself.
 */
export function runAsBoundary<T>(
  spanName: string,
  carrier: Partial<TraceCarrier> | undefined,
  currentMessageId: string | undefined,
  fn: () => T,
): T {
  const active = hasActiveSpan();

  if (active) {
    // Case 1 — reuse the already-active span as-is; spanName is ignored.
    // Functionally deriveContext() + runWithContext() for this one case,
    // which is exactly what makes runAsBoundary() safe to call even when the
    // caller can't be sure in advance whether a span is already active —
    // this is the direct fix for the webhook double-span risk (§8.5).
    const ctx = deriveContext(carrier, currentMessageId);
    return runWithContext(ctx, fn);
  }

  // Case 2/3 — no live span: create and activate a real root span, linked to
  // carrier.traceparent when it parses (case 2), unlinked otherwise (case 3).
  const correlationId = resolveCorrelationId(carrier?.correlationId);
  const causationId = resolveCausationId(
    currentMessageId,
    carrier?.causationId,
  );

  let span: Span | undefined;
  let ctx: TraceContext = freeze({ correlationId, causationId });
  try {
    const linkedSpanContext = extractLinkedSpanContext(carrier);
    const links = linkedSpanContext ? [{ context: linkedSpanContext }] : [];
    // Passing ROOT_CONTEXT as the parent context (rather than relying on no
    // context currently being active) is what structurally guarantees this is
    // always a new root span, never accidentally parented to something already
    // sitting in ambient context (§8.0's case 2/3 requirement).
    span = trace
      .getTracer(TRACER_NAME)
      .startSpan(spanName, { kind: SpanKind.CONSUMER, links }, ROOT_CONTEXT);
    const spanContext = span.spanContext();
    // With the SDK disabled or misconfigured there is no provider, so the span
    // is a non-recording no-op whose ids are all zeros. Stamping those onto the
    // context would make every queue/cron/event log line carry the same fake
    // traceId — so the ids are only copied when they are real (§10: degrade
    // to "no context", never to a placeholder).
    ctx = trace.isSpanContextValid(spanContext)
      ? freeze({
          traceId: spanContext.traceId,
          spanId: spanContext.spanId,
          correlationId,
          causationId,
        })
      : ctx;
  } catch {
    // Span creation failed: run the work unspanned rather than failing it.
    span = undefined;
  }

  if (span === undefined) return runWithContext(ctx, fn);

  const activeSpan = span;
  const activatedOtelContext = trace.setSpan(otelContext.active(), activeSpan);
  return otelContext.with(activatedOtelContext, () =>
    runWithContext(ctx, () => runAndEndSpan(activeSpan, fn)),
  );
}

/** Shared "end the span whether fn resolves, throws, or returns a promise
 *  that later settles" logic, used by both runAsBoundary() and startSpan() —
 *  a thrown/rejected error from fn is recorded on the span and re-thrown/
 *  re-rejected unchanged, never swallowed (§4.1, §10). */
function runAndEndSpan<T>(span: Span, fn: () => T): T {
  let result: T;
  try {
    result = fn();
  } catch (err) {
    failSpan(span, err);
    span.end();
    throw err;
  }
  if (isPromiseLike(result)) {
    return (result as unknown as Promise<unknown>).then(
      (value) => {
        span.end();
        return value;
      },
      (err: unknown) => {
        failSpan(span, err);
        span.end();
        throw err;
      },
    ) as unknown as T;
  }
  span.end();
  return result;
}

/**
 * Reads the CURRENT context and produces a carrier for a job's or event's
 * envelope metadata (§4.1, §8). correlationId is always present on the
 * result — if called outside any bound context, a fresh root context is
 * derived first rather than returning something half-empty.
 */
export function injectContext(): TraceCarrier {
  const ctx = getTraceContext() ?? deriveContext();
  const carrier: TraceCarrier = { correlationId: ctx.correlationId };
  if (ctx.causationId !== undefined) carrier.causationId = ctx.causationId;

  const active = hasActiveSpan();
  if (active) {
    const headers: Record<string, string> = {};
    propagation.inject(trace.setSpan(otelContext.active(), active), headers);
    if (headers.traceparent) carrier.traceparent = headers.traceparent;
    if (headers.tracestate) carrier.tracestate = headers.tracestate;
  }
  return Object.freeze(carrier);
}

/**
 * Manual span creation for work with no auto-instrumentation coverage (§4.1).
 * A thin wrapper over the OTel Tracer API: startActiveSpan() already gives us
 * exactly the "child if a span is active in ambient context, new root
 * otherwise" behavior the spec asks for, with no extra branching needed here.
 */
export function startSpan<T>(name: string, fn: () => T): T {
  const tracer = trace.getTracer(TRACER_NAME);
  return tracer.startActiveSpan(name, (span: Span) => {
    // The new span is active in OpenTelemetry, but the ALS TraceContext that
    // the Logger stamps on every line still names the PARENT span. Re-bind it
    // so a log written inside the child span points at the child.
    const parent = getTraceContext();
    const spanContext = span.spanContext();
    if (parent !== undefined && trace.isSpanContextValid(spanContext)) {
      return runWithContext(
        freeze({
          ...parent,
          traceId: spanContext.traceId,
          spanId: spanContext.spanId,
        }),
        () => runAndEndSpan(span, fn),
      );
    }
    return runAndEndSpan(span, fn);
  });
}

/**
 * Marks the CURRENTLY ACTIVE span as failed: records `error` as an `exception` event (type, message, stack) and
 * sets the span status to ERROR. A plain function like `startSpan()` — for call sites with no constructor to inject
 * into (the exception filters, a worker's catch block).
 *
 * Why it exists (Errors review F-17): the HTTP auto-instrumentation flips a server span to ERROR from the response
 * STATUS, but it never sees the exception — so a 5xx trace showed `ERROR` with no stack, no type and no message,
 * and a WebSocket or a background-job failure showed nothing at all. Only Tracing talks to OpenTelemetry (single
 * ownership), so Errors reaches the span through this function instead of importing `@opentelemetry/api`.
 *
 * Never throws and never creates a span: with OTel disabled, no active span, or an unsampled (non-recording) span
 * it is a no-op (§4.1, §10).
 */
export function recordSpanError(error: unknown): void {
  try {
    const span = trace.getActiveSpan();
    if (span === undefined || !span.isRecording()) return;
    failSpan(span, error);
  } catch {
    /* tracing never throws to its callers */
  }
}
