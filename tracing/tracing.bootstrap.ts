/**
 * tracing/tracing.bootstrap.ts — the side-effect entry point.
 *
 * Imported as the LITERAL FIRST import of main.ts (and by tracing.register.ts
 * when the app is started with `node --import`). ES modules are singletons by
 * URL, so importing it from both places runs `startTracing()` exactly once.
 *
 * Nothing else may import this file — TracingModule, the Logger and every
 * other consumer go through `tracing.state.ts` / `tracing/index.ts`, so that
 * importing `tracing/` never starts an SDK as a side effect (unit tests,
 * scripts, tooling).
 *
 * All logic lives in tracing.start.ts, which never throws.
 */
import { startTracing } from './tracing.start.js';

startTracing();
