/**
 * Sentry transport — Logger spec §24, written for `@sentry/node` 11.
 *
 * NEVER critical (§25's table only hard-wires Console) — Sentry being unreachable, misconfigured,
 * or not installed must degrade, never take the app down. `create()` is therefore an async
 * FACTORY that never throws: the SDK `import()` and `Sentry.init()` both happen inside one
 * try/catch, and any failure just means "this transport is not registered" (logger.module.ts
 * reports it through `emergencyLog`).
 *
 * The SDK is imported lazily so a project that never enables Sentry doesn't pay for loading it.
 *
 * ── What this transport is ──────────────────────────────────────────────────────────────────
 * An ERROR SINK, nothing else. It is not APM, not a process supervisor and not a request
 * recorder:
 *  - ERROR/FATAL → a real Sentry event (`captureException` with a reconstructed `Error`, so Sentry
 *    gets a stack; `captureMessage` when no error was passed).
 *  - WARN → a breadcrumb (only reached when `logging.sentry.minLevel` is `warn`).
 *  - AUDIT is NEVER sent: an audit record is a compliance artifact that must not leave the
 *    platform for a third-party SaaS, whatever the configured level.
 *  - Identical events are rate-limited per fingerprint (default: one per 60 s, with a
 *    `suppressedCount` tag on the next one) — one failing dependency must not burn the quota.
 *  - `beforeSend` runs the SAME redactor over message and exception text, drops request/user
 *    payloads and FAILS CLOSED (the event is dropped if scrubbing throws).
 *
 * ── Sentry 11 initialisation (verified against the official v10→v11 migration guide) ─────────
 *  - `sendDefaultPii` is REMOVED. Its replacement `dataCollection` flips the default: unset, v11
 *    collects user info, cookies, request/response bodies and DB query data. It is therefore set
 *    explicitly and restrictively below.
 *  - `skipOpenTelemetrySetup` is replaced by `enableOpenTelemetrySetup` (off by default, set
 *    explicitly to `false` so a future default change cannot make Sentry register its own tracer
 *    provider next to the app's NodeSDK).
 *  - `tracesSampleRate` is deliberately NOT set: with the app's own OpenTelemetry pipeline,
 *    Sentry tracing must stay off, otherwise every operation is traced twice in two pipelines.
 *  - `attachStacktrace` defaults to `true` in v11 (synthetic stacks on `captureMessage`); it is
 *    turned off because log lines are not exceptions and would otherwise count as errored sessions.
 *  - Node >= 20.19 / 22.12; start with `--import`, never `--require`.
 */
import type { LogEntry, LogLevel } from '../../logger.port.js';
import type { LogTransport, TransportHealth } from '../transport.interface.js';

export interface SentryTransportOptions {
  dsn: string;
  environment: string;
  /** Release identifier (git SHA / image tag) — makes issues attributable to a deployment. */
  release?: string;
  /** Applied to message and exception text in `beforeSend` (pass the logger's own redactor). */
  scrubText?: (text: string) => string;
  /** One event per fingerprint per window; `0` disables the limiter. Default 60 000 ms. */
  dedupeWindowMs?: number;
  /** Clock seam for tests. */
  now?: () => number;
  /** Extra SDK options merged LAST — a test seam (e.g. a capturing `transport`), never for production. */
  sdkOverrides?: Record<string, unknown>;
}

/**
 * `@sentry/node` is an OPTIONAL dependency. Importing it through a variable keeps TypeScript from
 * resolving its types, so a build without the package (`npm ci --omit=optional`) still compiles —
 * and the failed import is caught in `create()` and reported through `onFailure`.
 */
const SENTRY_PACKAGE = '@sentry/node';

// The exact surface used below — structural rather than `typeof import('@sentry/node')`, so this
// file type-checks in a project that has not installed `@sentry/node` (it is optional).
interface SentryScope {
  setLevel(level: string): void;
  setTag(key: string, value: string): void;
  setUser(user: { id: string }): void;
}
interface SentryIntegration {
  name: string;
}
interface SentryEventLike {
  message?: string;
  exception?: { values?: Array<{ value?: string }> };
  request?: unknown;
  user?: { id?: string | number } & Record<string, unknown>;
  [key: string]: unknown;
}
interface SentryInitOptions {
  dsn: string;
  environment: string;
  release?: string;
  enableOpenTelemetrySetup: boolean;
  attachStacktrace: boolean;
  dataCollection: Record<string, unknown>;
  integrations: (defaults: SentryIntegration[]) => SentryIntegration[];
  beforeSend: (event: SentryEventLike) => SentryEventLike | null;
  [key: string]: unknown;
}
interface SentrySdk {
  init(options: SentryInitOptions): void;
  withScope(fn: (scope: SentryScope) => void): void;
  captureException(err: unknown): void;
  captureMessage(message: string, level: string): void;
  addBreadcrumb(breadcrumb: {
    message: string;
    level: string;
    category: string;
    data: Record<string, string>;
  }): void;
  close(timeoutMs: number): Promise<boolean>;
}

const EVENT_LEVELS: ReadonlySet<LogLevel> = new Set(['error', 'fatal']);

/**
 * Default integrations that duplicate something the application already owns. Names are matched
 * against what the installed SDK reports, so a rename shows up in `integrationDropMisses` (and in
 * the contract spec that runs against the real SDK) instead of silently keeping the integration.
 */
export const SENTRY_INTEGRATIONS_TO_DROP: readonly string[] = [
  'OnUncaughtException', // process lifecycle belongs to main.ts
  'OnUnhandledRejection',
  'Http', // instrumentation belongs to the OpenTelemetry SDK
  'NodeFetch',
  'Undici',
  'Console', // would mirror every console.* line into breadcrumbs
  'LocalVariablesAsync', // captures local variable VALUES on exceptions — a secrets/PII risk
  'LocalVariables',
];

/** `dataCollection` for v11 — everything off. `stackFrameVariables` is the v11 name of the
 *  local-variables switch. */
export const SENTRY_DATA_COLLECTION: Readonly<Record<string, unknown>> = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  databaseQueryData: false,
  stackFrameVariables: false,
  genAI: { inputs: false, outputs: false },
  graphQL: { document: false, variables: false },
};

/** Sentry's severity vocabulary (`debug|info|warning|error|fatal`). */
const SENTRY_LEVEL: Record<LogLevel, string> = {
  trace: 'debug',
  debug: 'debug',
  info: 'info',
  audit: 'info', // never sent — see write()
  warn: 'warning',
  error: 'error',
  fatal: 'fatal',
};

const DEFAULT_DEDUPE_WINDOW_MS = 60_000;
const MAX_FINGERPRINTS = 500;

interface FingerprintState {
  lastSentAt: number;
  suppressed: number;
}

export class SentryTransport implements LogTransport {
  readonly name = 'sentry';
  /** Names in `SENTRY_INTEGRATIONS_TO_DROP` that the SDK did not report (stale after a rename). */
  integrationDropMisses: string[] = [];
  private lastError: string | undefined;
  private suppressedTotal = 0;
  private readonly fingerprints = new Map<string, FingerprintState>();
  private readonly dedupeWindowMs: number;
  private readonly now: () => number;

  private constructor(
    private readonly sentry: SentrySdk,
    options: SentryTransportOptions,
  ) {
    this.dedupeWindowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Never throws. Returns `undefined` if `@sentry/node` isn't installed or `init()` fails; the
   * caller simply doesn't register this transport then, and reports it through `onFailure`
   * (a silent "Sentry is not capturing" is exactly what an operator must be told about).
   */
  static async create(
    options: SentryTransportOptions,
    onFailure?: (err: unknown) => void,
    /** Injectable so the transport can be tested without the real SDK. */
    loadSdk: () => Promise<unknown> = () => import(SENTRY_PACKAGE),
  ): Promise<SentryTransport | undefined> {
    try {
      const sentry = (await loadSdk()) as SentrySdk;
      const transportRef: { current?: SentryTransport } = {};
      const scrub = options.scrubText ?? ((t: string) => t);
      sentry.init({
        dsn: options.dsn,
        environment: options.environment,
        ...(options.release !== undefined ? { release: options.release } : {}),
        // tracesSampleRate intentionally unset — the app's OpenTelemetry owns spans (see header).
        enableOpenTelemetrySetup: false,
        attachStacktrace: false,
        dataCollection: { ...SENTRY_DATA_COLLECTION },
        integrations: (defaults) => {
          const names = new Set(defaults.map((i) => i.name));
          if (transportRef.current)
            transportRef.current.integrationDropMisses =
              SENTRY_INTEGRATIONS_TO_DROP.filter((n) => !names.has(n));
          const drop = new Set(SENTRY_INTEGRATIONS_TO_DROP);
          return defaults.filter((i) => !drop.has(i.name));
        },
        beforeSend: (event) => scrubEvent(event, scrub),
        ...options.sdkOverrides,
      });
      const transport = new SentryTransport(sentry, options);
      transportRef.current = transport;
      return transport;
    } catch (err) {
      onFailure?.(err);
      return undefined;
    }
  }

  write(entry: LogEntry): void {
    try {
      // An audit record never leaves the platform for a third party.
      if (entry.level === 'audit') return;
      if (EVENT_LEVELS.has(entry.level)) {
        this.captureEvent(entry);
      } else if (entry.level === 'warn') {
        this.sentry.addBreadcrumb({
          message: entry.message,
          level: SENTRY_LEVEL[entry.level],
          category: typeof entry.module === 'string' ? entry.module : 'log',
          data: this.contextTags(entry),
        });
      }
      this.lastError = undefined;
    } catch (err) {
      // Isolated here, exactly like every other transport — see transport-dispatcher.ts (§23).
      this.lastError = (err as Error).message;
    }
  }

  /** Events dropped by the per-fingerprint limiter since start (visible for diagnostics/tests). */
  get suppressedEvents(): number {
    return this.suppressedTotal;
  }

  private captureEvent(entry: LogEntry): void {
    const suppressedBefore = this.admit(fingerprint(entry));
    if (suppressedBefore === undefined) {
      this.suppressedTotal++;
      return;
    }
    this.sentry.withScope((scope) => {
      scope.setLevel(SENTRY_LEVEL[entry.level]);
      for (const [key, value] of Object.entries(this.contextTags(entry)))
        scope.setTag(key, value);
      if (suppressedBefore > 0)
        scope.setTag('suppressedCount', String(suppressedBefore));
      if (entry.userId) scope.setUser({ id: entry.userId });

      const serialized = entry.error;
      if (serialized) {
        // Reconstruct a real Error so Sentry gets an actual stack rather than the flattened
        // `{name,message,stack}` shape §13 produces for storage.
        const reconstructed = new Error(serialized.message);
        reconstructed.name = serialized.name;
        if (serialized.stack) reconstructed.stack = serialized.stack;
        this.sentry.captureException(reconstructed);
      } else {
        this.sentry.captureMessage(entry.message, SENTRY_LEVEL[entry.level]);
      }
    });
  }

  /**
   * Returns how many identical events were suppressed since the last one that was SENT
   * (0 = none), or `undefined` when this one must itself be suppressed.
   */
  private admit(key: string): number | undefined {
    if (this.dedupeWindowMs <= 0) return 0;
    const now = this.now();
    const state = this.fingerprints.get(key);
    if (state && now - state.lastSentAt < this.dedupeWindowMs) {
      state.suppressed++;
      return undefined;
    }
    const carried = state?.suppressed ?? 0;
    // Re-insert so Map order == recency; evict the oldest when over the cap (bounded memory).
    this.fingerprints.delete(key);
    this.fingerprints.set(key, { lastSentAt: now, suppressed: 0 });
    if (this.fingerprints.size > MAX_FINGERPRINTS) {
      const oldest = this.fingerprints.keys().next().value;
      if (oldest !== undefined) this.fingerprints.delete(oldest);
    }
    return carried;
  }

  private contextTags(entry: LogEntry): Record<string, string> {
    const out: Record<string, string> = {};
    if (entry.correlationId) out.correlationId = entry.correlationId;
    if (entry.causationId) out.causationId = entry.causationId;
    if (entry.traceId) out.traceId = entry.traceId;
    if (entry.spanId) out.spanId = entry.spanId;
    return out;
  }

  health(): TransportHealth {
    return this.lastError === undefined
      ? { healthy: true }
      : { healthy: false, message: this.lastError };
  }

  async close(): Promise<void> {
    try {
      // §34 — best-effort final flush within Sentry's own send queue; TransportDispatcher.close()
      // wraps this call in its own timeout as well.
      await this.sentry.close(2000);
    } catch {
      /* isolated — a failed final flush must never block shutdown (§23, §34) */
    }
  }
}

/** name + message + first stack frame: stable across occurrences, distinct across call sites. */
function fingerprint(entry: LogEntry): string {
  const err = entry.error;
  if (!err) return `msg\n${entry.message}`;
  const frame = /\n\s*at\s+[^\n]+/.exec(err.stack ?? '')?.[0]?.trim() ?? '';
  return `${err.name}\n${err.message}\n${frame}`;
}

/**
 * Runs the logger's redactor over everything free-text, strips request/user payloads down to the
 * bare minimum and fails CLOSED: if scrubbing throws, the event is dropped rather than sent raw.
 */
function scrubEvent(
  event: SentryEventLike,
  scrub: (text: string) => string,
): SentryEventLike | null {
  try {
    if (typeof event.message === 'string') event.message = scrub(event.message);
    for (const v of event.exception?.values ?? [])
      if (typeof v.value === 'string') v.value = scrub(v.value);
    delete event.request;
    if (event.user) {
      const id = event.user.id;
      event.user = id !== undefined ? { id } : undefined;
    }
    return event;
  } catch {
    return null;
  }
}
