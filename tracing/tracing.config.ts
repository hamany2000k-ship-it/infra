/**
 * tracing/tracing.config.ts — pure parsing and validation of the OTEL_* /
 * TRACING_* environment (§6). No side effects, no `process.env` access: the
 * caller passes the environment in, which is what makes every rule below
 * unit-testable and keeps `process.env` confined to the one file Tracing's
 * boundary exception covers (tracing.start.ts).
 *
 * Design rules, all of them consequences of "Tracing is non-critical (§10)":
 *   - a bad value NEVER throws and NEVER silently becomes 0 — it falls back to
 *     a documented default AND produces a warning the caller writes to stderr;
 *   - a value that makes tracing impossible (no service name, no/invalid
 *     endpoint, unsupported protocol) yields `misconfigured` with the reason,
 *     so health reports "broken", not "off".
 *
 * OpenTelemetry JS 3.x note: `@opentelemetry/sdk-trace` no longer reads the
 * OTEL_BSP_* variables, so they are parsed here and passed in code.
 */

export type OtlpProtocol = 'grpc' | 'http/protobuf';

export const SUPPORTED_PROTOCOLS: readonly OtlpProtocol[] = [
  'grpc',
  'http/protobuf',
];

export interface BatchSettings {
  readonly maxQueueSize: number;
  readonly maxExportBatchSize: number;
  readonly scheduledDelayMillis: number;
  readonly exportTimeoutMillis: number;
}

export interface TracingSettings {
  readonly serviceName: string;
  readonly protocol: OtlpProtocol;
  /** The final URL handed to the exporter (signal path already applied). */
  readonly tracesUrl: string;
  readonly samplingRatio: number;
  /** When false (the default) an inbound `traceparent` sampled flag is NOT
   *  honoured — a client must not be able to force 100% sampling. */
  readonly trustRemoteParent: boolean;
  readonly resourceAttributes: Readonly<Record<string, string>>;
  readonly batch: BatchSettings;
  /** Upper bound on `sdk.shutdown()`; counted in the app's close budget. */
  readonly shutdownTimeoutMs: number;
  /** Incoming-request path prefixes that never produce a span. */
  readonly ignoredPaths: readonly string[];
}

export type TracingEnvResult =
  | { readonly status: 'disabled' }
  | { readonly status: 'misconfigured'; readonly detail: string }
  | {
      readonly status: 'ready';
      readonly settings: TracingSettings;
      readonly warnings: readonly string[];
    };

export const DEFAULT_BATCH: BatchSettings = Object.freeze({
  maxQueueSize: 8_192,
  maxExportBatchSize: 1_024,
  scheduledDelayMillis: 2_000,
  exportTimeoutMillis: 10_000,
});
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
export const DEFAULT_IGNORED_PATHS: readonly string[] = Object.freeze([
  '/health',
  '/metrics',
]);

type Env = Readonly<Record<string, string | undefined>>;

function parseRatio(
  raw: string | undefined,
  fallback: number,
  warnings: string[],
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    warnings.push(
      `invalid OTEL_TRACES_SAMPLER_ARG "${raw}" (expected a number in [0,1]); using ${fallback}`,
    );
    return fallback;
  }
  return n;
}

function parsePositiveInt(
  name: string,
  raw: string | undefined,
  fallback: number,
  warnings: string[],
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    warnings.push(
      `invalid ${name} "${raw}" (expected a positive integer); using ${fallback}`,
    );
    return fallback;
  }
  return n;
}

function parseBoolean(
  name: string,
  raw: string | undefined,
  fallback: boolean,
  warnings: string[],
): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  warnings.push(
    `invalid ${name} "${raw}" (expected true|false); using ${fallback}`,
  );
  return fallback;
}

/** `key=value,key2=value2` — split on the FIRST `=` only (values may contain
 *  `=`: base64, URLs with queries) and percent-decode per the OTel spec. */
export function parseResourceAttributes(
  raw: string | undefined,
): Array<[string, string]> {
  if (!raw) return [];
  const out: Array<[string, string]> = [];
  for (const pair of raw.split(',')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    if (key.length === 0) continue;
    let value = pair.slice(idx + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      /* keep the raw value */
    }
    out.push([key, value]);
  }
  return out;
}

function resolveTracesUrl(
  protocol: OtlpProtocol,
  env: Env,
): { url: string } | { error: string } {
  const signalEndpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  const baseEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const raw = signalEndpoint || baseEndpoint;
  if (!raw) return { error: 'OTEL_EXPORTER_OTLP_ENDPOINT not set' };

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { error: `endpoint "${raw}" is not a valid URL` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: `endpoint "${raw}" must use http:// or https://` };
  }
  // A signal-specific endpoint is used exactly as given (OTel spec); the base
  // endpoint gets the signal path for HTTP, and is left alone for gRPC.
  if (signalEndpoint) return { url: signalEndpoint };
  if (protocol === 'grpc') return { url: raw };
  return { url: `${raw.replace(/\/+$/, '')}/v1/traces` };
}

export function readTracingEnv(env: Env): TracingEnvResult {
  if (env.OTEL_SDK_DISABLED === 'true') return { status: 'disabled' };

  const serviceName = env.OTEL_SERVICE_NAME?.trim();
  if (!serviceName) {
    return { status: 'misconfigured', detail: 'OTEL_SERVICE_NAME not set' };
  }

  const protocolRaw = (
    env.OTEL_EXPORTER_OTLP_PROTOCOL ?? 'http/protobuf'
  ).trim();
  if (!(SUPPORTED_PROTOCOLS as readonly string[]).includes(protocolRaw)) {
    return {
      status: 'misconfigured',
      detail: `unsupported OTEL_EXPORTER_OTLP_PROTOCOL "${protocolRaw}" (supported: ${SUPPORTED_PROTOCOLS.join(', ')})`,
    };
  }
  const protocol = protocolRaw as OtlpProtocol;

  const url = resolveTracesUrl(protocol, env);
  if ('error' in url) return { status: 'misconfigured', detail: url.error };

  const warnings: string[] = [];
  const production = env.NODE_ENV === 'production';
  const samplingRatio = parseRatio(
    env.OTEL_TRACES_SAMPLER_ARG,
    production ? 0.1 : 1.0,
    warnings,
  );

  const maxQueueSize = parsePositiveInt(
    'OTEL_BSP_MAX_QUEUE_SIZE',
    env.OTEL_BSP_MAX_QUEUE_SIZE,
    DEFAULT_BATCH.maxQueueSize,
    warnings,
  );
  let maxExportBatchSize = parsePositiveInt(
    'OTEL_BSP_MAX_EXPORT_BATCH_SIZE',
    env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE,
    DEFAULT_BATCH.maxExportBatchSize,
    warnings,
  );
  if (maxExportBatchSize > maxQueueSize) {
    warnings.push(
      `OTEL_BSP_MAX_EXPORT_BATCH_SIZE (${maxExportBatchSize}) exceeds the queue size (${maxQueueSize}); clamped`,
    );
    maxExportBatchSize = maxQueueSize;
  }
  const batch: BatchSettings = {
    maxQueueSize,
    maxExportBatchSize,
    scheduledDelayMillis: parsePositiveInt(
      'OTEL_BSP_SCHEDULE_DELAY',
      env.OTEL_BSP_SCHEDULE_DELAY,
      DEFAULT_BATCH.scheduledDelayMillis,
      warnings,
    ),
    exportTimeoutMillis: parsePositiveInt(
      'OTEL_BSP_EXPORT_TIMEOUT',
      env.OTEL_BSP_EXPORT_TIMEOUT,
      DEFAULT_BATCH.exportTimeoutMillis,
      warnings,
    ),
  };

  // Precedence (OTel spec): OTEL_SERVICE_NAME beats service.name inside
  // OTEL_RESOURCE_ATTRIBUTES, so the service name is applied LAST.
  const resourceAttributes: Record<string, string> = {};
  if (env.NODE_ENV) {
    resourceAttributes['deployment.environment.name'] = env.NODE_ENV;
  }
  for (const [key, value] of parseResourceAttributes(
    env.OTEL_RESOURCE_ATTRIBUTES,
  )) {
    resourceAttributes[key] = value;
  }
  resourceAttributes['service.name'] = serviceName;

  const ignoredPaths = (
    env.TRACING_IGNORE_PATHS ?? DEFAULT_IGNORED_PATHS.join(',')
  )
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.startsWith('/'));

  return {
    status: 'ready',
    warnings,
    settings: {
      serviceName,
      protocol,
      tracesUrl: url.url,
      samplingRatio,
      trustRemoteParent: parseBoolean(
        'TRACING_TRUST_REMOTE_PARENT',
        env.TRACING_TRUST_REMOTE_PARENT,
        false,
        warnings,
      ),
      resourceAttributes,
      batch,
      shutdownTimeoutMs: parsePositiveInt(
        'TRACING_SHUTDOWN_TIMEOUT_MS',
        env.TRACING_SHUTDOWN_TIMEOUT_MS,
        DEFAULT_SHUTDOWN_TIMEOUT_MS,
        warnings,
      ),
      ignoredPaths,
    },
  };
}
