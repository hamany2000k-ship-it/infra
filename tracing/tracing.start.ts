/**
 * tracing/tracing.start.ts — constructs and starts the OpenTelemetry SDK.
 *
 * §2.1's documented, narrow exception to governing principle #5: this is the
 * ONE file in Tracing that reads `process.env` (OTEL_* / TRACING_*), because
 * Config cannot exist yet — Tracing has to be running before the app's other
 * imports are loaded.
 *
 * Contract (§10 — Tracing is unconditionally non-critical):
 *   - `startTracing()` NEVER throws. Any failure (bad env, missing exporter
 *     package, SDK constructor error) marks tracing `misconfigured`, writes
 *     one line to stderr and lets the application boot untraced.
 *   - It is idempotent: a second call is a no-op.
 *   - It performs no work at import time. The side effect lives in
 *     tracing.bootstrap.ts, which is what main.ts imports first.
 *
 * Order: read+validate env → env-leak self-check → exporter → processors →
 * sampler → NodeSDK.start() → ESM-hook self-check.
 */
import { createRequire } from 'node:module';
import type { SpanExporter } from '@opentelemetry/sdk-trace';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { readTracingEnv, type TracingSettings } from './tracing.config.js';
import {
  CountingSpanExporter,
  PassThroughSpanProcessor,
  type TracingObservation,
} from './tracing.health.js';
import {
  buildInstrumentations,
  checkEnvFileLeakage,
  defaultInstrumentationEnv,
} from './tracing.instrumentations.js';
import { buildSampler } from './tracing.sampler.js';
import {
  tracingObservation,
  tracingRuntime,
  type ShutdownableSdk,
  type TracingRuntime,
} from './tracing.state.js';

const nodeRequire = createRequire(import.meta.url);

/** What `createSdk` receives — everything NodeSDK needs, already validated. */
export interface SdkBlueprint {
  readonly settings: TracingSettings;
  readonly exporter: SpanExporter;
  readonly batchProcessor: BatchSpanProcessor;
  readonly passThroughProcessor: PassThroughSpanProcessor;
  readonly instrumentations: ReturnType<
    typeof buildInstrumentations
  >['instrumentations'];
}

export interface StartableSdk extends ShutdownableSdk {
  start(): void;
}

export interface StartTracingOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly observation?: TracingObservation;
  readonly runtime?: TracingRuntime;
  readonly writeStderr?: (line: string) => void;
  /** Test seam: replace the real NodeSDK. */
  readonly createSdk?: (blueprint: SdkBlueprint) => StartableSdk;
  /** Test seam: replace the real OTLP exporter. */
  readonly createExporter?: (settings: TracingSettings) => SpanExporter;
}

/** The one export of the OTLP exporter packages this file uses. */
interface OtlpExporterModule {
  readonly OTLPTraceExporter: new (config: {
    url: string;
    timeoutMillis: number;
  }) => SpanExporter;
}

let started = false;

/** The one exporter for the one configured endpoint (Anti-Pattern #10).
 *  Loaded with `createRequire` so the gRPC exporter — and its native
 *  `@grpc/grpc-js` — is only loaded when OTEL_EXPORTER_OTLP_PROTOCOL=grpc. */
export function createOtlpExporter(settings: TracingSettings): SpanExporter {
  const config = {
    url: settings.tracesUrl,
    timeoutMillis: settings.batch.exportTimeoutMillis,
  };
  // Structural type, not `typeof import('<exporter package>')`: the gRPC exporter is an OPTIONAL
  // install, and a type-level reference to an uninstalled package would break `tsc` for everyone.
  const { OTLPTraceExporter } = nodeRequire(
    settings.protocol === 'grpc'
      ? '@opentelemetry/exporter-trace-otlp-grpc'
      : '@opentelemetry/exporter-trace-otlp-proto',
  ) as OtlpExporterModule;
  return new OTLPTraceExporter(config);
}

function defaultCreateSdk(blueprint: SdkBlueprint): StartableSdk {
  return new NodeSDK({
    resource: resourceFromAttributes({
      ...blueprint.settings.resourceAttributes,
    }),
    sampler: buildSampler({
      ratio: blueprint.settings.samplingRatio,
      trustRemoteParent: blueprint.settings.trustRemoteParent,
    }),
    // Pinned to W3C Trace Context ONLY — baggage deliberately excluded (§6,
    // §18): undeclared key/value state crossing every boundary would violate
    // the fixed four-field context design. Hard-coded so the exclusion holds
    // even if OTEL_PROPAGATORS is misconfigured to include "baggage".
    textMapPropagator: new W3CTraceContextPropagator(),
    // Registered AFTER the batching processor: the pass-through only counts.
    spanProcessors: [blueprint.batchProcessor, blueprint.passThroughProcessor],
    instrumentations: blueprint.instrumentations,
  });
}

/** Host of the exporter URL — never the credentials, path or query. */
function endpointHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
}

export function startTracing(options: StartTracingOptions = {}): void {
  const observation = options.observation ?? tracingObservation;
  const runtime = options.runtime ?? tracingRuntime;
  const env = options.env ?? process.env;
  const stderr =
    options.writeStderr ?? ((line: string) => void process.stderr.write(line));
  const say = (line: string): void => {
    try {
      stderr(`[tracing] ${line}\n`);
    } catch {
      /* stderr closed — nothing sensible left to do */
    }
  };
  // Unit tests (NODE_ENV=test) stay quiet; every other environment is told.
  const quiet = env.NODE_ENV === 'test';

  if (started && options.runtime === undefined) return;
  started = true;

  try {
    if (!quiet) {
      for (const w of checkEnvFileLeakage(options.cwd, env))
        say(`warning: ${w}`);
    }

    const result = readTracingEnv(env);
    if (result.status === 'disabled') {
      observation.markDisabled();
      return;
    }
    if (result.status === 'misconfigured') {
      observation.markMisconfigured(result.detail);
      if (!quiet)
        say(
          `NOT ACTIVE — ${result.detail}. The application continues without tracing.`,
        );
      return;
    }

    const { settings, warnings } = result;
    if (!quiet) for (const w of warnings) say(`warning: ${w}`);
    observation.setSamplingRatio(settings.samplingRatio);
    runtime.shutdownTimeoutMs = settings.shutdownTimeoutMs;

    const exporter = (options.createExporter ?? createOtlpExporter)(settings);
    const batchProcessor = new BatchSpanProcessor({
      exporter: new CountingSpanExporter(exporter, observation),
      ...settings.batch,
    });
    observation.attachBatchProcessor(batchProcessor);

    const built = buildInstrumentations(
      { ignoredPaths: settings.ignoredPaths },
      // `cwd` only decides which node_modules the driver probe looks in.
      defaultInstrumentationEnv(options.cwd),
    );
    if (!quiet) for (const n of built.notices) say(`notice: ${n}`);

    const sdk = (options.createSdk ?? defaultCreateSdk)({
      settings,
      exporter,
      batchProcessor,
      passThroughProcessor: new PassThroughSpanProcessor(observation),
      instrumentations: built.instrumentations,
    });
    sdk.start();
    runtime.sdk = sdk;
    observation.markInitialized();

    if (!runtime.loaderHookRegistered) {
      // Replaces the old phantom "instrumentation-attachment self-check": the
      // one thing that can be known for certain is whether the ESM loader hook
      // was installed. Without it the SDK reports healthy while spans for
      // ESM-imported libraries are silently missing.
      const detail =
        'ESM loader hook not registered — instrumentation coverage is partial. Start with `node --import ./dist/infrastructure/tracing/tracing.register.js dist/main.js`.';
      observation.setWarning(detail);
      if (!quiet) say(`warning: ${detail}`);
    }
    if (!quiet) {
      say(
        `active service=${settings.serviceName} protocol=${settings.protocol} endpoint=${endpointHost(settings.tracesUrl)} ratio=${settings.samplingRatio} trustRemoteParent=${settings.trustRemoteParent}`,
      );
    }
  } catch (err) {
    runtime.sdk = undefined;
    const message = err instanceof Error ? err.message : String(err);
    observation.markMisconfigured(`init failed: ${message}`);
    if (!quiet) say(`init failed, continuing without tracing: ${message}`);
  }
}
