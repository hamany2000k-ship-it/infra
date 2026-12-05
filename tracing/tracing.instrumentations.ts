/**
 * tracing/tracing.instrumentations.ts — the concrete instrumentation list (§7)
 * and the startup self-checks that run alongside it.
 *
 * §7 is a "one adapter at a time, per capability" policy — NOT
 * `getNodeAutoInstrumentations()`, which instruments everything and pulls in
 * every transitive dependency. Each instrumentation is instantiated here
 * individually, so §7's "Build now / Build when / Deferred" table is enforced
 * by what is imported, not by enabled/disabled flags.
 *
 *  Always on : HTTP (also extracts/continues W3C traceparent, §8.0/§8.1),
 *              Undici (spans only if the app uses global `fetch`).
 *  Driver-bound (loaded ONLY when the app actually depends on the driver, so a
 *  project without Redis/Prisma neither installs nor pays for them):
 *              ioredis (`requireParentSpan: true`, so BullMQ polling and
 *              heartbeats never create parentless root spans),
 *              Prisma (tracing is GA in Prisma 6.2+/7.x — the old
 *              `previewFeatures = ["tracing"]` flag must NOT be present).
 *  Queue      : intentionally absent — the in-house queue has no
 *              auto-instrumentation; `runAsBoundary()` (§4.1, §8.2) is the
 *              mechanism.
 *  Coverage self-report: drivers that are installed but NOT instrumented
 *              (e.g. `mongodb`) are listed at boot, so a store that is
 *              invisible to traces is reported on the first boot rather than
 *              found in the next review.
 */
import * as fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { Span } from '@opentelemetry/api';
import type { Instrumentation } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';

const nodeRequire = createRequire(import.meta.url);

// ── HTTP hooks (pure — exported for unit tests) ──────────────────────────────

/** True when `url` falls under one of the ignored path prefixes. A prefix
 *  matches on a path-segment boundary: `/health` ignores `/health` and
 *  `/health/ready`, but not `/healthy-eating`. The query string is ignored. */
export function isIgnoredPath(
  url: string | undefined,
  prefixes: readonly string[],
): boolean {
  if (!url) return false;
  const pathname = url.split('?', 1)[0] ?? '';
  return prefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/** Names the server span by its route TEMPLATE (`GET /users/:id`) instead of a
 *  bare `GET`, and sets `http.route`. Runs when the span is about to end, by
 *  which time Express has matched the route. Raw URLs are never used — they
 *  would explode span-name cardinality and leak identifiers. */
export function applyRouteAttribute(span: Span, request: unknown): void {
  try {
    const req = request as {
      method?: unknown;
      baseUrl?: unknown;
      route?: { path?: unknown };
    };
    const routePath = req.route?.path;
    if (typeof routePath !== 'string') return;
    const route = `${typeof req.baseUrl === 'string' ? req.baseUrl : ''}${routePath}`;
    span.setAttribute('http.route', route);
    if (typeof req.method === 'string')
      span.updateName(`${req.method} ${route}`);
  } catch {
    /* an instrumentation hook must never throw */
  }
}

// ── driver-bound instrumentations ────────────────────────────────────────────

interface OptionalInstrumentation {
  /** Enabled only when the application resolves this package. */
  readonly driver: string;
  readonly packageName: string;
  readonly exportName: string;
  readonly options?: Record<string, unknown>;
}

const OPTIONAL_INSTRUMENTATIONS: readonly OptionalInstrumentation[] = [
  {
    driver: 'ioredis',
    packageName: '@opentelemetry/instrumentation-ioredis',
    exportName: 'IORedisInstrumentation',
    options: { requireParentSpan: true },
  },
  {
    driver: '@prisma/client',
    packageName: '@prisma/instrumentation',
    exportName: 'PrismaInstrumentation',
  },
];

/** Drivers that have no instrumentation in this build. Reported when present. */
const UNINSTRUMENTED_DRIVERS: readonly { driver: string; hint: string }[] = [
  {
    driver: 'mongodb',
    hint: 'add @opentelemetry/instrumentation-mongodb or wrap repository calls in startSpan()',
  },
  {
    driver: 'pg',
    hint: 'covered by Prisma only when Prisma is the client; direct pg use needs @opentelemetry/instrumentation-pg',
  },
  { driver: 'amqplib', hint: 'add @opentelemetry/instrumentation-amqplib' },
  { driver: 'socket.io', hint: 'add @opentelemetry/instrumentation-socket.io' },
  {
    driver: '@aws-sdk/client-s3',
    hint: 'add @opentelemetry/instrumentation-aws-sdk',
  },
];

export interface InstrumentationEnv {
  /** Resolves `id` from the application's own node_modules, or throws. */
  readonly resolve: (id: string) => string;
  /** Loads an instrumentation package synchronously. */
  readonly load: (id: string) => Record<string, unknown>;
}

export function defaultInstrumentationEnv(
  cwd: string = process.cwd(),
): InstrumentationEnv {
  return {
    resolve: (id) => nodeRequire.resolve(id, { paths: [cwd] }),
    load: (id) => nodeRequire(id) as Record<string, unknown>,
  };
}

function isResolvable(env: InstrumentationEnv, id: string): boolean {
  try {
    env.resolve(id);
    return true;
  } catch {
    return false;
  }
}

export interface BuiltInstrumentations {
  readonly instrumentations: Instrumentation[];
  /** Human-readable boot notices (skipped/failed/uncovered). */
  readonly notices: string[];
}

export function buildInstrumentations(
  options: { ignoredPaths: readonly string[] },
  env: InstrumentationEnv = defaultInstrumentationEnv(),
): BuiltInstrumentations {
  const notices: string[] = [];
  const instrumentations: Instrumentation[] = [
    new HttpInstrumentation({
      ignoreIncomingRequestHook: (req: IncomingMessage) =>
        isIgnoredPath(req.url, options.ignoredPaths),
      applyCustomAttributesOnSpan: (span, request) =>
        applyRouteAttribute(span, request),
    }),
    new UndiciInstrumentation(),
  ];

  for (const spec of OPTIONAL_INSTRUMENTATIONS) {
    if (!isResolvable(env, spec.driver)) continue;
    try {
      const Ctor = env.load(spec.packageName)[spec.exportName] as
        | (new (config?: Record<string, unknown>) => Instrumentation)
        | undefined;
      if (typeof Ctor !== 'function') {
        notices.push(
          `${spec.packageName} does not export ${spec.exportName}; ${spec.driver} is not instrumented`,
        );
        continue;
      }
      instrumentations.push(new Ctor(spec.options));
    } catch (err) {
      notices.push(
        `${spec.driver} is installed but ${spec.packageName} failed to load (${(err as Error).message}); it is not instrumented`,
      );
    }
  }

  for (const { driver, hint } of UNINSTRUMENTED_DRIVERS) {
    if (isResolvable(env, driver)) {
      notices.push(
        `${driver} is installed but has no tracing instrumentation — ${hint}`,
      );
    }
  }
  return { instrumentations, notices };
}

// ── .env leakage self-check (§6) ─────────────────────────────────────────────

/** `.env`, `.env.production`, … — but NOT templates, which legitimately
 *  document OTEL_* keys and ship in images. */
const ENV_FILE_PATTERN = /^\.env(\.(?!example$|sample$|template$|dist$).+)?$/;
const OTEL_KEY_PATTERN =
  /^\s*(?:export\s+)?(OTEL_[A-Z0-9_]+|TRACING_[A-Z0-9_]+)\s*=/gm;

/**
 * Tracing reads ONLY the real process environment (it must start before Config
 * exists). A key that appears in a `.env*` file but is absent from the process
 * environment is therefore silently ignored — that is the mistake worth
 * flagging. A key that IS in the environment (e.g. the app was started with
 * `node --env-file=.env`) is fine and produces no warning. Key NAMES only are
 * reported, never values. Best-effort: never blocks boot (§10).
 */
export function checkEnvFileLeakage(
  rootDir: string = process.cwd(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const warnings: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(rootDir);
  } catch {
    return warnings;
  }
  for (const name of entries) {
    if (!ENV_FILE_PATTERN.test(name)) continue;
    let content: string;
    try {
      content = fs.readFileSync(path.join(rootDir, name), 'utf8');
    } catch {
      continue;
    }
    const ignored = new Set<string>();
    for (const match of content.matchAll(OTEL_KEY_PATTERN)) {
      const key = match[1];
      if (key !== undefined && env[key] === undefined) ignored.add(key);
    }
    if (ignored.size > 0) {
      warnings.push(
        `${[...ignored].sort().join(', ')} found in ${name} but not in the process environment — Tracing reads process.env only (start with --env-file or set them on the platform); see Tracing spec §6`,
      );
    }
  }
  return warnings;
}
