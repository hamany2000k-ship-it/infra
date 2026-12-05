/**
 * tracing/index.ts — the ONLY public surface of the Tracing module (§5, §13,
 * §16), mirroring config/index.ts's own role for Config.
 *
 * Everything else (tracing.bootstrap.ts's SDK internals, tracing.context.ts's
 * ALS singleton, tracing.propagation.ts's branching logic, tracing.health.ts's
 * processor/exporter decorators, …) is unreachable from outside `tracing/`,
 * enforced by the same ESLint boundary rule Config uses: `src/infrastructure/
 * tracing/**` may only be imported via this file. The correlation header's NAME
 * is owned here (`CORRELATION_ID_HEADER`, below): HTTP and every other consumer
 * import that constant instead of configuring or re-typing it, so two modules can
 * never disagree about which header carries the id. (`http.correlationHeader`, the
 * configurable name the first HTTP design had, no longer exists.)
 *
 * tracing.bootstrap.ts is NOT re-exported here on purpose: it is imported
 * exactly once, directly, as the literal first line of main.ts (§15.1) —
 * never through this barrel file, and never by any other consumer.
 */

// Plain functions — no DI, no constructor injection (§4.2). Call sites that
// would otherwise need to thread a DI token through several layers (Logger's
// hot-path formatter, an error class's constructor, a low-level utility with
// no constructor at all) reach the same singleton context store through a
// plain function call instead. These are not a second implementation — they
// are the literal functions TracingServiceImpl (tracing.module.ts) delegates
// to, both backed by the same module-level AsyncLocalStorage singleton.
export { getTraceContext, runWithContext } from './tracing.context.js';
export {
  deriveContext,
  injectContext,
  recordSpanError,
  runAsBoundary,
  startSpan,
} from './tracing.propagation.js';
// NOTE: §4.2's own code sketch enumerates getTraceContext/runWithContext/
// deriveContext/runAsBoundary/injectContext but not startSpan, even though
// §4.1 defines startSpan as an ordinary TracingService method and §4.2's own
// opening paragraph — reaching the same DI-free store from a constructor-less
// call site — applies to it identically. Exporting it as a plain function too
// is a deliberate, spec-consistent extension of that enumeration, not a
// deviation from it: withholding the one port method whose entire purpose is
// ad hoc manual span creation from the DI-free surface would undercut §4.2's
// own stated rationale for the other five.

// `recordSpanError` is a second deliberate extension of the same kind as `startSpan` above: a DI-free function for
// call sites with no constructor (Errors' exception filters, a worker's catch). It is NOT a TracingService port
// method — marking a span failed is not part of what a consumer injects; see its own doc comment in
// tracing.propagation.ts.

export { TracingModule } from './tracing.module.js';
// The one place the correlation header's name is defined — see the header comment of this file.
export { CORRELATION_ID_HEADER } from './tracing.http.js';
// Bounded + idempotent SDK flush — for a fatal-error path in main.ts that exits before Nest's hooks run.
export { shutdownTracing } from './tracing.shutdown.js';
export { TRACING_SERVICE } from './tracing.tokens.js';

export type {
  TraceCarrier,
  TraceContext,
  TracingHealth,
  TracingMetricsSnapshot,
  TracingService,
} from './tracing.port.js';

// §13 — a real testing utility, not an internal leak (matches config/index.ts's
// own export of staticSource for exactly the same reason).
export { withTraceContext } from './testing/with-trace-context.js';
