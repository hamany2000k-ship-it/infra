import { vi, type Mock } from 'vitest';
import http from 'node:http';
import type { Socket } from 'node:net';
import {
  clearDrainHooksForTests,
  installGracefulShutdown,
  registerDrainHook,
  type GracefulShutdownOptions,
  type ShutdownLogger,
} from './http-shutdown.hook.js';
import {
  isShuttingDown,
  resetShutdownStateForTests,
} from './shutdown-state.js';
import {
  getHttpMetricsSnapshot,
  resetHttpMetricsForTests,
} from '../observation/http.observation.js';

interface Harness {
  server: http.Server;
  port: number;
  close: Mock;
  completed: number[];
  forced: number[];
  logs: string[];
  shutdown: (signal?: string) => Promise<void>;
  completion: Promise<number>;
}

async function harness(
  handler: http.RequestListener,
  options: Partial<GracefulShutdownOptions> & {
    appClose?: () => Promise<void>;
  } = {},
): Promise<Harness> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const close = vi.fn(options.appClose ?? (async () => undefined));
  const completed: number[] = [];
  const forced: number[] = [];
  const logs: string[] = [];
  const logger: ShutdownLogger = {
    info: (m) => void logs.push(`info:${m}`),
    warn: (m) => void logs.push(`warn:${m}`),
    error: (m) => void logs.push(`error:${m}`),
  };
  let resolveCompletion!: (code: number) => void;
  const completion = new Promise<number>(
    (resolve) => (resolveCompletion = resolve),
  );
  const app = { getHttpServer: () => server, close } as never;
  const shutdown = installGracefulShutdown(app, {
    timeoutMs: 1000,
    pollMs: 5,
    signals: [], // never register real SIGTERM handlers from a test
    logger,
    onComplete: (code) => {
      completed.push(code);
      resolveCompletion(code);
    },
    onForceExit: (code) => void forced.push(code),
    ...options,
  });
  return { server, port, close, completed, forced, logs, shutdown, completion };
}

function get(
  port: number,
  path = '/',
): Promise<{ status: number; connection?: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ port, path, agent: false }, (res) => {
        res.resume();
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            connection: res.headers.connection,
          }),
        );
      })
      .on('error', reject);
  });
}

describe('installGracefulShutdown() (§12)', () => {
  beforeEach(() => resetShutdownStateForTests());
  afterEach(() => resetShutdownStateForTests());

  it('marks the process as draining, closes the listener, THEN calls app.close(), then completes with exit code 0', async () => {
    const h = await harness((_req, res) => res.end('ok'));
    expect(isShuttingDown()).toBe(false);
    await h.shutdown('SIGTERM');
    expect(isShuttingDown()).toBe(true);
    expect(h.server.listening).toBe(false);
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.completed).toEqual([0]);
    expect(h.logs).toContain('info:HTTP drained — closing application modules');
    expect(h.logs).not.toContain('info:Graceful shutdown complete'); // would be written after the Logger is closed: never delivered
  });

  it('is idempotent — a second signal while shutting down does nothing', async () => {
    const h = await harness((_req, res) => res.end('ok'));
    await Promise.all([h.shutdown('SIGTERM'), h.shutdown('SIGINT')]);
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.completed).toEqual([0]);
  });

  it('lets an in-flight request finish before the listener is torn down', async () => {
    // Event-driven, not `sleep(30)`: on a slow machine the request may still be unparsed after 30 ms, and Node treats a connection
    // with no parsed request as IDLE — `closeIdleConnections()` would reset it (ECONNRESET on Windows CI).
    let entered!: () => void;
    const inHandler = new Promise<void>((resolve) => (entered = resolve));
    const h = await harness((_req, res) => {
      entered();
      setTimeout(() => res.end('done'), 120);
    });
    const inflight = get(h.port);
    await inHandler; // the request is now genuinely in flight
    await h.shutdown('SIGTERM');
    expect((await inflight).status).toBe(200);
    expect(h.completed).toEqual([0]);
  });

  it('keeps serving during drainDelayMs while already reporting "draining" (so readiness can flip first)', async () => {
    const h = await harness((_req, res) => res.end('ok'), {
      drainDelayMs: 600, // generous: a loaded machine must still be inside the window when the probe arrives
    });
    const done = h.shutdown('SIGTERM');
    await vi.waitFor(() => expect(isShuttingDown()).toBe(true));
    expect(isShuttingDown()).toBe(true);
    expect(h.server.listening).toBe(true);
    expect((await get(h.port)).status).toBe(200); // still accepted inside the delay window
    await done;
    expect(h.server.listening).toBe(false);
  });

  it('force-closes a request that outlives timeoutMs, and still shuts the app down cleanly', async () => {
    let entered!: () => void;
    const inHandler = new Promise<void>((resolve) => (entered = resolve));
    const h = await harness(
      () => {
        entered(); // never responds
      },
      { timeoutMs: 80 },
    );
    const hung = get(h.port).catch(() => ({ status: 0 }));
    await inHandler; // in flight for real — an unparsed connection would be closed as idle and the deadline never reached
    const started = Date.now();
    await h.shutdown('SIGTERM');
    expect(Date.now() - started).toBeLessThan(800);
    expect(await hung).toEqual({ status: 0 }); // connection was cut
    expect(h.logs).toContain(
      'warn:Drain timeout reached — closing remaining connections',
    );
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.completed).toEqual([0]);
  });

  it('exits with code 1 (and logs) when app.close() throws, instead of an unhandled rejection', async () => {
    const h = await harness((_req, res) => res.end('ok'), {
      appClose: async () => {
        throw new Error('redis quit failed');
      },
    });
    await h.shutdown('SIGTERM');
    expect(h.completed).toEqual([1]);
    expect(h.logs).toContain('error:Graceful shutdown failed');
  });

  it('force-exits via the hard deadline when app.close() hangs forever', async () => {
    const h = await harness((_req, res) => res.end('ok'), {
      timeoutMs: 30,
      closeTimeoutMs: 60,
      appClose: () => new Promise<void>(() => undefined),
    });
    void h.shutdown('SIGTERM');
    await vi.waitFor(() => expect(h.forced).toEqual([1]), { timeout: 5000 });
    expect(h.forced).toEqual([1]);
    expect(h.logs).toContain(
      'error:Graceful shutdown exceeded its hard deadline — forcing exit',
    );
    expect(h.completed).toEqual([]); // normal completion never happened
  });
});

// ── drain hooks ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('installGracefulShutdown() — drain hooks (§12 step 3)', () => {
  beforeEach(() => {
    resetShutdownStateForTests();
    clearDrainHooksForTests();
  });
  afterEach(() => {
    resetShutdownStateForTests();
    clearDrainHooksForTests();
  });

  it('runs registered hooks and option hooks AFTER readiness flipped and BEFORE the listener closes', async () => {
    const seen: Array<{
      hook: string;
      draining: boolean;
      listening: boolean;
      served: number;
    }> = [];
    const h = await harness((_req, res) => res.end('ok'), {
      drainHooks: [
        async () => {
          seen.push({
            hook: 'option',
            draining: isShuttingDown(),
            listening: h.server.listening,
            served: (await get(h.port)).status,
          });
        },
      ],
    });
    registerDrainHook('realtime', () => {
      seen.push({
        hook: 'registered',
        draining: isShuttingDown(),
        listening: h.server.listening,
        served: 0,
      });
    });
    await h.shutdown('SIGTERM');
    expect(seen.map((s) => s.hook).sort()).toEqual(['option', 'registered']);
    for (const s of seen) {
      expect(s.draining).toBe(true); // readiness is already 503…
      expect(s.listening).toBe(true); // …but the listener is still open: late-routed requests are answered, not refused
    }
    expect(seen.find((s) => s.hook === 'option')?.served).toBe(200);
    expect(h.completed).toEqual([0]);
  });

  it('runs hooks in PARALLEL, so two slow modules cost the slower one, not the sum', async () => {
    const h = await harness((_req, res) => res.end('ok'));
    const slow = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, 150));
    registerDrainHook('a', slow);
    registerDrainHook('b', slow);
    registerDrainHook('c', slow);
    const started = Date.now();
    await h.shutdown('SIGTERM');
    expect(Date.now() - started).toBeLessThan(400);
  });

  it('runs hooks only after drainDelayMs (readiness must be seen failing first)', async () => {
    const h = await harness((_req, res) => res.end('ok'), {
      drainDelayMs: 120,
    });
    let ranAt = 0;
    registerDrainHook('late', () => void (ranAt = Date.now()));
    const started = Date.now();
    await h.shutdown('SIGTERM');
    expect(ranAt - started).toBeGreaterThanOrEqual(100);
  });

  it('a hook that throws is logged and does NOT stop the shutdown', async () => {
    const h = await harness((_req, res) => res.end('ok'));
    registerDrainHook('broken', () => {
      throw new Error('boom');
    });
    let second = false;
    registerDrainHook('fine', () => void (second = true));
    await h.shutdown('SIGTERM');
    expect(second).toBe(true);
    expect(h.logs).toContain(
      'error:Drain hook "broken" failed — continuing the shutdown',
    );
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.completed).toEqual([0]);
  });

  it('a hook that hangs is bounded by drainHookTimeoutMs', async () => {
    const h = await harness((_req, res) => res.end('ok'), {
      drainHookTimeoutMs: 60,
    });
    registerDrainHook('stuck', () => new Promise<void>(() => undefined));
    const started = Date.now();
    await h.shutdown('SIGTERM');
    expect(Date.now() - started).toBeLessThan(800);
    expect(h.logs).toContain(
      'error:Drain hook "stuck" failed — continuing the shutdown',
    );
    expect(h.completed).toEqual([0]);
  });

  it('registerDrainHook returns an unregister function, and re-registering a name replaces the hook', async () => {
    const h = await harness((_req, res) => res.end('ok'));
    const calls: string[] = [];
    const off = registerDrainHook('gone', () => void calls.push('gone'));
    off();
    registerDrainHook('same', () => void calls.push('first'));
    registerDrainHook('same', () => void calls.push('second'));
    await h.shutdown('SIGTERM');
    expect(calls).toEqual(['second']);
  });
});

// ── upgraded (WebSocket) connections ─────────────────────────────────────────────────────────────────────────────────────────
// A raw HTTP `Upgrade` is enough to reproduce what matters: Node hands the socket off, and `server.close()` /
// `closeIdleConnections()` / `closeAllConnections()` never touch it again. (`http.module.integration.spec.ts` repeats this with a
// real Nest gateway on socket.io.)
describe('installGracefulShutdown() — upgraded connections (R2 H-3)', () => {
  beforeEach(() => {
    resetShutdownStateForTests();
    resetHttpMetricsForTests();
    clearDrainHooksForTests();
  });
  afterEach(() => {
    resetShutdownStateForTests();
    resetHttpMetricsForTests();
    clearDrainHooksForTests();
  });

  async function upgradeHarness(
    options: Partial<GracefulShutdownOptions> = {},
    installBeforeListen = false,
  ) {
    const server = http.createServer((_req, res) => res.end('ok'));
    // Like Socket.IO's engine: an `upgrade` listener that completes the handshake and keeps the socket.
    server.on('upgrade', (_req, socket) => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n',
      );
      socket.resume(); // a real WebSocket library reads its socket and answers a client hang-up with its own end() —
      socket.on('end', () => socket.end()); // …`http.Server` keeps sockets half-open (allowHalfOpen), so without this a hang-up is never completed
    });
    const logs: string[] = [];
    const completed: number[] = [];
    const app = {
      getHttpServer: () => server,
      close: async () => undefined,
    } as never;
    const logger: ShutdownLogger = {
      info: (m) => void logs.push(`info:${m}`),
      warn: (m) => void logs.push(`warn:${m}`),
      error: (m) => void logs.push(`error:${m}`),
    };
    const install = () =>
      installGracefulShutdown(app, {
        timeoutMs: 5000,
        pollMs: 5,
        signals: [],
        logger,
        onComplete: (code) => void completed.push(code),
        onForceExit: () => undefined,
        ...options,
      });
    let shutdown: (signal?: string) => Promise<void>;
    if (installBeforeListen) {
      shutdown = install(); // main.ts order: the hook is installed before the server listens
      await new Promise<void>((resolve) => server.listen(0, resolve));
    } else {
      await new Promise<void>((resolve) => server.listen(0, resolve));
      shutdown = install();
    }
    const port = (server.address() as { port: number }).port;
    return { server, port, logs, completed, shutdown };
  }

  function connectUpgraded(
    port: number,
  ): Promise<{ socket: Socket; closed: Promise<number> }> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        port,
        headers: { Connection: 'Upgrade', Upgrade: 'test' },
        agent: false,
      });
      req.on('upgrade', (_res, socket) => {
        socket.on('error', () => undefined);
        const opened = Date.now();
        resolve({
          socket: socket as Socket,
          closed: new Promise<number>((r) =>
            socket.once('close', () => r(Date.now() - opened)),
          ),
        });
      });
      req.on('error', reject);
      req.end();
    });
  }

  it.each([
    ['installed after listen()', false],
    ['installed BEFORE listen() (registers at `listening`)', true],
  ])(
    'closes upgraded sockets as soon as the listener closes — it does not burn timeoutMs (%s)',
    async (_label, before) => {
      const h = await upgradeHarness({}, before);
      const a = await connectUpgraded(h.port);
      const b = await connectUpgraded(h.port);
      const started = Date.now();
      await h.shutdown('SIGTERM');
      await Promise.all([a.closed, b.closed]);
      expect(Date.now() - started).toBeLessThan(1500); // timeoutMs is 5000: waiting for the sockets would have cost all of it
      expect(h.logs).not.toContain(
        'warn:Drain timeout reached — closing remaining connections',
      );
      expect(getHttpMetricsSnapshot().http_shutdown_upgraded_closed_total).toBe(
        2,
      );
      expect(h.completed).toEqual([0]);
    },
  );

  it('spreads the closes: each socket closes at closeAfterMs + random × spreadMs', async () => {
    const h = await upgradeHarness({
      upgraded: { closeAfterMs: 100, spreadMs: 200 },
      random: () => 0.5,
    });
    const a = await connectUpgraded(h.port);
    const started = Date.now();
    await h.shutdown('SIGTERM');
    await a.closed;
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(170); // 100 + 0.5 × 200 = 200ms (timer granularity)
    expect(elapsed).toBeLessThan(1500);
  });

  it('a socket whose slot lies beyond the deadline is still closed at the deadline, and counted', async () => {
    const h = await upgradeHarness({
      timeoutMs: 150,
      upgraded: { closeAfterMs: 60_000 },
    });
    const a = await connectUpgraded(h.port);
    const started = Date.now();
    await h.shutdown('SIGTERM');
    await a.closed;
    expect(Date.now() - started).toBeLessThan(1500);
    expect(h.logs).toContain(
      'warn:Drain timeout reached — closing remaining connections',
    );
    expect(getHttpMetricsSnapshot().http_shutdown_upgraded_closed_total).toBe(
      1,
    );
    expect(h.completed).toEqual([0]);
  });

  it('a socket that closed on its own before shutdown is forgotten (no leak, no double count)', async () => {
    const h = await upgradeHarness();
    const a = await connectUpgraded(h.port);
    a.socket.destroy();
    await a.closed;
    await vi.waitFor(async () => {
      // the SERVER side has noticed the hang-up and forgotten the socket
      const open = await new Promise<number>((resolve) =>
        h.server.getConnections((_err, count) => resolve(count)),
      );
      expect(open).toBe(0);
    });
    await h.shutdown('SIGTERM');
    expect(getHttpMetricsSnapshot().http_shutdown_upgraded_closed_total).toBe(
      0,
    );
  });
});
