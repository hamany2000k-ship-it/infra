/**
 * Graceful shutdown — HTTP spec §12, step 1 of this project's total shutdown order (business modules' own `OnApplicationShutdown`
 * hooks run during `app.close()`, then Tracing, Logger, Resilience, Redis, … by lifecycle PHASE).
 *
 * This is deliberately NOT a Nest `OnApplicationShutdown` provider: draining the HTTP server must happen BEFORE `app.close()` is
 * even called — `close()` is what TRIGGERS every module's own shutdown hooks, and those should only start once HTTP has already
 * stopped accepting new work. `installGracefulShutdown()` therefore owns the SIGTERM/SIGINT handler itself and calls
 * `app.close()` as its OWN last step — main.ts calls this instead of `app.enableShutdownHooks()`. (That is also why the order does
 * not depend on where `HttpModule` sits in AppModule's imports.)
 *
 * ── Sequence ────────────────────────────────────────────────────────────────
 *  1. `markDraining()` — `/health/readiness` answers 503 and every response carries `Connection: close` from this instant.
 *  2. `drainDelayMs` (default 0; set ~5 000 on Kubernetes/ALB) — keep serving while the orchestrator notices the failing
 *     readiness probe and removes this instance from rotation. Closing the listener at once instead means requests still being
 *     routed here get connection-refused — the "5xx spike on every deploy".
 *  3. DRAIN HOOKS (`registerDrainHook()` / `options.drainHooks`) — a module that owns long-lived connections (Realtime) is told to
 *     stop accepting work, tell its clients to reconnect, and close them its own way (e.g. in jittered batches). Run in parallel,
 *     each bounded by `drainHookTimeoutMs`; one that throws or hangs is logged and does not stop the shutdown.
 *  4. `server.close()` + a poll loop that sweeps keep-alive sockets which became idle (`closeIdleConnections()` is a ONE-SHOT
 *     sweep, so it is repeated), until the server is closed or `timeoutMs` elapses; then `closeAllConnections()`.
 *     UPGRADED (WebSocket) connections are handled separately — see below.
 *  5. `app.close()` — business → Tracing → Logger → Resilience → Redis hooks.
 *  6. Exit: code 0, or 1 if any step threw. A hard deadline (`drainDelayMs + timeoutMs + closeTimeoutMs`) force-exits with 1 if
 *     something (a stuck `OnApplicationShutdown`) hangs: an orchestrator's SIGKILL is the alternative, and it loses the logs.
 *
 * ── Upgraded connections (WebSocket) ────────────────────────────────────────
 * Node's `server.close()` waits for EVERY connection, and `closeIdleConnections()` / `closeAllConnections()` do not touch a socket
 * that was handed off by an `upgrade` — so with one Socket.IO client connected, step 4 used to wait the whole `timeoutMs`, log
 * "Drain timeout reached", and only then let `app.close()` (which is what closes the gateways) run: every deploy paid the full
 * timeout on every pod. Upgraded sockets have no in-flight HTTP request to wait for, so they are tracked and closed as soon as the
 * listener closes: after `upgraded.closeAfterMs`, each at a random moment inside `upgraded.spreadMs` (default 0 = immediately).
 * A client sees an ordinary transport close and reconnects — to another instance, because readiness has been 503 since step 1.
 * With very many sockets per pod set `spreadMs` (a few seconds) so that they do not all reconnect in the same instant; or close
 * them yourself in a drain hook (step 3) and leave this as the backstop.
 *
 * Size `terminationGracePeriodSeconds` ABOVE `drainDelayMs + timeoutMs + closeTimeoutMs`, and `timeoutMs` ≥ `http.timeout.requestMs`
 * so an in-flight request that is within its own budget is allowed to finish.
 *
 * Durations are measured with `performance.now()` (monotonic): a wall-clock step during shutdown must not end the drain early or
 * stretch it.
 */
import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { performance } from 'node:perf_hooks';
import {
  recordObserverFailure,
  recordUpgradedSocketClosed,
} from '../observation/http.observation.js';
import { markDraining } from './shutdown-state.js';

/** The slice of Logger's `ILogger` this needs — structural, so tests can pass a plain recorder. */
export interface ShutdownLogger {
  info(message: string, metadata?: Record<string, unknown>): void;
  warn(message: string, metadata?: Record<string, unknown>): void;
  error(
    message: string,
    error?: unknown,
    metadata?: Record<string, unknown>,
  ): void;
}

/** Called once, after readiness has flipped and `drainDelayMs` has elapsed, before the listener is closed. */
export type DrainHook = () => void | Promise<void>;

export interface GracefulShutdownOptions {
  /** Budget for in-flight requests to finish after the listener closes. */
  timeoutMs: number;
  signals?: readonly NodeJS.Signals[];
  pollMs?: number;
  /** Time between flipping readiness to 503 and closing the listener. Default 0. */
  drainDelayMs?: number;
  /** Budget for `app.close()` (all modules' shutdown hooks) before the process is force-exited. Default 10 000. */
  closeTimeoutMs?: number;
  /** Extra drain hooks (in addition to those added with `registerDrainHook`). */
  drainHooks?: readonly DrainHook[];
  /** Budget for EACH drain hook. Default 5 000, never more than `timeoutMs`. */
  drainHookTimeoutMs?: number;
  /** How upgraded (WebSocket) connections are closed once the listener has closed. */
  upgraded?: {
    /** Wait before the first upgraded socket is closed. Default 0. */
    closeAfterMs?: number;
    /** Each socket is closed at a random moment within this window after `closeAfterMs`, spreading the reconnects. Default 0. */
    spreadMs?: number;
  };
  logger?: ShutdownLogger;
  /** Test hook — defaults to `process.exit(exitCode)`. */
  onComplete?: (exitCode: number) => void;
  /** Test hook — called when the hard deadline fires. Defaults to `process.exit(1)`. */
  onForceExit?: (exitCode: number) => void;
  /** Test hook — defaults to `Math.random`. */
  random?: () => number;
}

const DEFAULT_SIGNALS: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGINT'];
const DEFAULT_POLL_MS = 25;
const DEFAULT_CLOSE_TIMEOUT_MS = 10_000;
const DEFAULT_DRAIN_HOOK_TIMEOUT_MS = 5_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// ── drain-hook registry ──────────────────────────────────────────────────────────────────────────────────────────────────────
// Module-level on purpose: the module that owns the connections (Realtime) registers from its own `onModuleInit`, without knowing how
// or whether `main.ts` configured `installGracefulShutdown`. Bounded: a hook is a function reference, registered once per module.
const registeredHooks = new Map<string, DrainHook>();

/** Registers a drain hook under a unique `name` (re-registering a name replaces it). Returns a function that removes it. */
export function registerDrainHook(name: string, hook: DrainHook): () => void {
  registeredHooks.set(name, hook);
  return () => void registeredHooks.delete(name);
}

/** Test-only. */
export function clearDrainHooksForTests(): void {
  registeredHooks.clear();
}

async function runWithTimeout(
  name: string,
  hook: DrainHook,
  timeoutMs: number,
  logger?: ShutdownLogger,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(hook),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`drain hook "${name}" exceeded ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    logger?.error(
      `Drain hook "${name}" failed — continuing the shutdown`,
      error,
    ); // never stops the shutdown
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ── upgraded-socket tracking ─────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Records every socket the server hands off through `upgrade`. Registered when the server STARTS LISTENING, not at install time:
 * Socket.IO's engine replaces the `upgrade` listeners that exist when it attaches (it re-dispatches only non-engine paths to
 * them), and it attaches during `app.init()` — before `listening`. A listener added at `main.ts` time would silently never see a
 * Socket.IO connection.
 */
function trackUpgradedSockets(server: Server): Set<Duplex> {
  const sockets = new Set<Duplex>();
  const track = (_req: unknown, socket: Duplex): void => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };
  if (server.listening) server.on('upgrade', track);
  else server.once('listening', () => server.on('upgrade', track));
  return sockets;
}

export function installGracefulShutdown(
  app: INestApplication,
  options: GracefulShutdownOptions,
): (signal?: string) => Promise<void> {
  const server = app.getHttpServer() as Server;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const drainDelayMs = options.drainDelayMs ?? 0;
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const drainHookTimeoutMs = Math.min(
    options.drainHookTimeoutMs ?? DEFAULT_DRAIN_HOOK_TIMEOUT_MS,
    options.timeoutMs,
  );
  const closeAfterMs = options.upgraded?.closeAfterMs ?? 0;
  const spreadMs = Math.min(options.upgraded?.spreadMs ?? 0, options.timeoutMs);
  const random = options.random ?? Math.random;
  const { logger } = options;
  const upgradedSockets = trackUpgradedSockets(server);
  let shuttingDown = false;

  const destroyUpgraded = (socket: Duplex): void => {
    if (socket.destroyed) return;
    socket.destroy();
    recordUpgradedSocketClosed();
  };

  const closeUpgraded = (
    timers: Array<ReturnType<typeof setTimeout>>,
  ): void => {
    for (const socket of upgradedSockets) {
      const delay = closeAfterMs + Math.floor(random() * spreadMs);
      if (delay <= 0) {
        destroyUpgraded(socket);
        continue;
      }
      const timer = setTimeout(() => destroyUpgraded(socket), delay);
      timer.unref?.();
      timers.push(timer);
    }
  };

  const shutdown = async (signal?: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    markDraining();
    logger?.info('Graceful shutdown started', {
      signal,
      drainDelayMs,
      timeoutMs: options.timeoutMs,
    });

    let exitCode = 0;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const hardDeadlineMs = drainDelayMs + options.timeoutMs + closeTimeoutMs;
    const hardKill = setTimeout(() => {
      logger?.error(
        'Graceful shutdown exceeded its hard deadline — forcing exit',
        undefined,
        { hardDeadlineMs },
      );
      try {
        (options.onForceExit ?? ((code: number) => process.exit(code)))(1);
      } catch {
        recordObserverFailure();
      }
    }, hardDeadlineMs);
    hardKill.unref();

    try {
      if (drainDelayMs > 0) await sleep(drainDelayMs);

      const hooks: Array<[string, DrainHook]> = [
        ...registeredHooks,
        ...(options.drainHooks ?? []).map((hook, i): [string, DrainHook] => [
          `options[${i}]`,
          hook,
        ]),
      ];
      if (hooks.length > 0)
        await Promise.all(
          hooks.map(([name, hook]) =>
            runWithTimeout(name, hook, drainHookTimeoutMs, logger),
          ),
        );

      let closed = false;
      const closedPromise = new Promise<void>((resolve) => {
        server.close(() => {
          closed = true;
          resolve();
        });
      });
      closeUpgraded(timers); // upgraded sockets have nothing in flight: do not make the listener wait for them

      const deadline = performance.now() + options.timeoutMs;
      while (!closed && performance.now() < deadline) {
        server.closeIdleConnections(); // sweep sockets that became idle since the last poll
        await sleep(pollMs);
      }
      if (closed) await closedPromise;
      else
        logger?.warn('Drain timeout reached — closing remaining connections', {
          timeoutMs: options.timeoutMs,
        });
      server.closeAllConnections(); // force-close anything still mid-flight past the deadline
      for (const socket of upgradedSockets) destroyUpgraded(socket); // …and any upgraded socket still waiting for its slot

      // Logged BEFORE `app.close()` on purpose: that call is what flushes and closes the Logger's transports, so a line written
      // after it (the old "Graceful shutdown complete") never reached any of them.
      logger?.info('HTTP drained — closing application modules');
      await app.close(); // NOW triggers business/Tracing/Logger/Resilience/Redis OnApplicationShutdown hooks
    } catch (error) {
      exitCode = 1;
      logger?.error('Graceful shutdown failed', error);
    } finally {
      clearTimeout(hardKill);
      for (const timer of timers) clearTimeout(timer);
      (options.onComplete ?? ((code: number) => process.exit(code)))(exitCode);
    }
  };

  for (const signal of options.signals ?? DEFAULT_SIGNALS)
    process.once(signal, () => void shutdown(signal));
  return shutdown; // exposed for tests — never called by application code directly
}
