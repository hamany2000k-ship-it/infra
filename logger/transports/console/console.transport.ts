/**
 * Console transport — Logger spec §19. The one MANDATORY-Core transport (§42);
 * `critical: true` in `LoggerModule` registration (§25 — "the guaranteed-
 * available fallback — if this fails, nothing else can be trusted to be
 * working either").
 *
 * Built on `pino` (JSON mode) and `pino-pretty` (pretty mode) rather than a
 * hand-rolled `JSON.stringify`/ANSI formatter — real, battle-tested
 * serialization and dev-mode formatting instead of reinventing both. What
 * stays entirely OURS, upstream of this file, is everything the spec defines
 * that neither library has any notion of: the AUDIT level, the
 * redaction/error-serialization/backpressure/sampling pipeline, the exact
 * field set (§11), and the Config/Tracing integration — `entry-builder.ts`
 * hands this transport an already-complete, already-redacted, already-
 * depth-bounded plain object; pino's only job here is turning that object
 * into bytes on the right stream, fast.
 *
 * ── Why two pino instances, not one ─────────────────────────────────────────
 * §19 requires stdout for ordinary levels and stderr for ERROR/FATAL (Unix
 * convention) — pino has no single-instance way to route by level to two
 * DIFFERENT destinations without duplicating lines onto both (its own
 * `multistream` composes minimum-level SUBSCRIPTIONS, not mutually exclusive
 * ranges). Two plain instances, each bound to its own stream, and a single
 * `if` per write, is simpler and exactly matches Unix convention.
 *
 * ── Why AUDIT is a pino `customLevel` at 35, not a home-grown level system ──
 * pino's own 6 levels are trace=10, debug=20, info=30, warn=40, error=50,
 * fatal=60 (a fixed, well-known numbering). `customLevels: { audit: 35 }`
 * (`useOnlyCustomLevels` left false) ADDS audit between info and warn without
 * touching the other six. Its position between info and warn is pinned by
 * console.transport.spec.ts against the INSTALLED pino (10.x; pino 10's only breaking
 * change was dropping Node 18, `customLevels`/`formatters.level` are unchanged from 9.x), so a
 * future pino that renumbered levels fails a test instead of mis-ordering AUDIT (SPEC-ERRATA.md E-L5).
 *
 * ── The pino instances run at level `trace` ─────────────────────────────────
 * pino's own default minimum is `info`: with the default, `logging.level=debug|trace` (already
 * decided upstream by LevelHolder) still lost every debug/trace line here, silently. Level
 * filtering belongs to LoggerService; this transport writes whatever it is handed.
 *
 * ── Backpressure and EPIPE ──────────────────────────────────────────────────
 * `stream.write()` returning `false` means the pipe is full (a stalled log shipper). The write then
 * returns a promise that settles on `drain`, which makes `TransportDispatcher` queue the following
 * lines in its priority buffer (dropping low-priority first, counting the drops) instead of piling
 * them up unboundedly inside the stream. A closed pipe (EPIPE) must not become an uncaught
 * 'error' event: a listener records it in `health()` instead.
 *
 * ── pino-pretty is loaded lazily ────────────────────────────────────────────
 * Only when `mode: 'pretty'`; a production image that omitted it (or never uses pretty) never
 * imports it, and if it cannot be loaded the transport falls back to JSON rather than crashing.
 *
 * ── Field order (§11) is "recommended," and pino has its own opinion ────────
 * Passing our own object as pino's SOLE argument (never a second positional
 * message string) means pino serializes exactly our object's own key order,
 * with one exception: pino's `formatters.level` hook injects `level` itself,
 * ahead of every key in our object — so the byte-level order out of this
 * transport is `level, timestamp, message, …` rather than `timestamp, level,
 * message, …`. Every real JSON consumer (Datadog, ELK, CloudWatch) parses
 * this as a map, not order-sensitively, so this is accepted as a pragmatic
 * cost of using pino's real serializer rather than reordering it back by hand.
 */
import { createRequire } from 'node:module';
import pino, { type Logger as PinoLogger } from 'pino';
import type { LogEntry, LogLevel } from '../../logger.port.js';
import type { LogTransport, TransportHealth } from '../transport.interface.js';

export type ConsoleMode = 'json' | 'pretty';

export interface ConsoleTransportOptions {
  mode: ConsoleMode;
  /** Injectable write streams — defaults to the real process streams; tests supply fakes. */
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  /** Test seam: replace the on-demand `pino-pretty` loader (return `undefined` to simulate it being absent). */
  loadPretty?: () => PrettyFormatter | undefined;
}

const ERROR_LEVELS: ReadonlySet<LogLevel> = new Set(['error', 'fatal']);

/** Between info (30) and warn (40) — see this file's header. */
const AUDIT_LEVEL_VALUE = 35;
const PRETTY_CUSTOM_LEVELS = `audit:${AUDIT_LEVEL_VALUE}`;
const PRETTY_CUSTOM_COLORS =
  'trace:gray,debug:cyan,info:green,audit:magenta,warn:yellow,error:red,fatal:redBright';

/**
 * Sits between pino and the real stream so the transport can see `write()`'s return value
 * (pino itself ignores it). Anything with a `write()` is a valid pino destination.
 */
class StreamSink {
  /** `false` after a write that the stream could not accept immediately (pipe full). */
  accepted = true;
  constructor(private readonly stream: NodeJS.WritableStream) {}
  write(chunk: string): void {
    this.accepted = this.stream.write(chunk);
  }
}

function makePinoWriter(destination: StreamSink): PinoLogger<'audit'> {
  return pino<'audit'>(
    {
      // Level filtering already happened in LoggerService — never let pino's default (`info`)
      // swallow debug/trace here.
      level: 'trace',
      base: null, // no pid/hostname — not part of §11's field set
      timestamp: false, // `entry.timestamp` is already a real ISO-8601 field on the object we pass
      customLevels: { audit: AUDIT_LEVEL_VALUE },
      formatters: { level: (label: string) => ({ level: label }) },
    },
    destination,
  );
}

/** `JSON.stringify` throws on circular structures and BigInt (pino's JSON mode copes; the
 *  pretty path did not, so a dev-mode log line carrying such a value vanished silently). The
 *  redactor now removes both upstream — this is the defence-in-depth for anything that still
 *  slips through (e.g. a `toJSON()` that returns a cycle). */
function safeStringify(entry: LogEntry): string {
  try {
    return JSON.stringify(entry);
  } catch (err) {
    return JSON.stringify({
      timestamp: entry.timestamp,
      level: entry.level,
      message: entry.message,
      logSerializationError: (err as Error).message.split('\n')[0],
    });
  }
}

export type PrettyFormatter = (jsonLine: string) => string;

/** Loads pino-pretty on demand; `undefined` when it is not installed. */
function loadPrettyFormatter(): PrettyFormatter | undefined {
  try {
    // Structural type: `pino-pretty` is a dev-time nicety, not a build-time dependency.
    const { prettyFactory } = createRequire(import.meta.url)('pino-pretty') as {
      prettyFactory: (options: Record<string, unknown>) => PrettyFormatter;
    };
    return prettyFactory({
      colorize: true,
      translateTime: false, // `timestamp` is already a formatted ISO string; print it as-is
      messageKey: 'message',
      levelKey: 'level',
      customLevels: PRETTY_CUSTOM_LEVELS,
      customColors: PRETTY_CUSTOM_COLORS,
      useOnlyCustomProps: false,
    });
  } catch {
    return undefined;
  }
}

export class ConsoleTransport implements LogTransport {
  readonly name = 'console';
  /** The mode actually in effect (`pretty` degrades to `json` when pino-pretty cannot be loaded). */
  readonly mode: ConsoleMode;
  private readonly stdoutStream: NodeJS.WritableStream;
  private readonly stderrStream: NodeJS.WritableStream;
  private readonly stdoutSink: StreamSink;
  private readonly stderrSink: StreamSink;
  private readonly stdoutPino: PinoLogger<'audit'>;
  private readonly stderrPino: PinoLogger<'audit'>;
  private readonly formatPretty?: PrettyFormatter;
  private lastError: string | undefined;

  constructor(options: ConsoleTransportOptions) {
    this.stdoutStream = options.stdout ?? process.stdout;
    this.stderrStream = options.stderr ?? process.stderr;
    this.stdoutSink = new StreamSink(this.stdoutStream);
    this.stderrSink = new StreamSink(this.stderrStream);
    this.stdoutPino = makePinoWriter(this.stdoutSink);
    this.stderrPino = makePinoWriter(this.stderrSink);
    this.formatPretty =
      options.mode === 'pretty'
        ? (options.loadPretty ?? loadPrettyFormatter)()
        : undefined;
    this.mode = this.formatPretty ? 'pretty' : 'json';
    // A closed pipe (EPIPE) is reported through health(), never as an uncaught 'error' event.
    for (const stream of new Set([this.stdoutStream, this.stderrStream]))
      stream.on?.('error', (err: Error) => {
        this.lastError = err.message;
      });
  }

  /**
   * Synchronous in the normal case. Returns a promise ONLY when the stream reported a full pipe,
   * settling on `drain` — see the header. Never throws.
   */
  write(entry: LogEntry): Promise<void> | void {
    const toStderr = ERROR_LEVELS.has(entry.level);
    const stream = toStderr ? this.stderrStream : this.stdoutStream;
    const sink = toStderr ? this.stderrSink : this.stdoutSink;
    try {
      sink.accepted = true;
      if (this.formatPretty) {
        sink.accepted = stream.write(this.formatPretty(safeStringify(entry)));
      } else {
        const { level, ...rest } = entry; // pino's formatters.level hook supplies `level` itself
        (toStderr ? this.stderrPino : this.stdoutPino)[level](rest);
      }
      this.lastError = undefined;
    } catch (err) {
      this.lastError = (err as Error).message;
      return;
    }
    if (!sink.accepted && typeof stream.once === 'function')
      return new Promise<void>((resolve) => {
        stream.once('drain', () => resolve());
      });
  }

  health(): TransportHealth {
    return this.lastError === undefined
      ? { healthy: true }
      : { healthy: false, message: this.lastError };
  }

  // async-shaped for transports that need it (File/HTTP, §42); nothing to flush here: these
  // pino instances were constructed on a plain caller-owned stream, never pino's own
  // fd-based `pino.destination()`/SonicBoom, so pino itself holds nothing to close.
  async close(): Promise<void> {
    /* nothing to flush or close */
  }
}
