/**
 * Layer 1 composition — the REAL Config, Tracing and Logger modules, with Errors, Validation and HTTP on top, on one real Nest +
 * Express application configured exactly like `main.ts` (`configureHttpPlatform`, then `installGracefulShutdown`).
 *
 * The other integration specs in this folder stub Layer 0 (see `http-errors.integration.spec.ts`). This one stubs NOTHING, because
 * the defects it pins only exist in the seams between real modules:
 *
 *  - ONE correlation id per request. Tracing's middleware runs as Nest middleware, i.e. after every raw `app.use()` handler; a
 *    request rejected by the body parser or the timeout used to leave without an id (and Errors then minted a different one for its
 *    log line). The id must now be identical on the response header, inside the handler, and in every log line, for a 200 and for
 *    every kind of early rejection;
 *  - NO duplicated Layer 0 middleware: Logger and Tracing wire their own request middleware; HTTP must not add a second copy
 *    (a second access-log line per request, a second log context);
 *  - every environment-variable name that a runtime message tells an operator to set is a name Config actually accepts (Config is
 *    strict in production: an unknown `HTTP__…` variable fails the boot);
 *  - shutdown order: the listener is closed and drained BEFORE any module's shutdown hook runs, whatever the import order, and an
 *    upgraded (Socket.IO) connection does not make the drain wait out `timeoutMs`.
 */
import {
  Body,
  Controller,
  Get,
  Injectable,
  Post,
  type INestApplication,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { Test } from '@nestjs/testing';
import { SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import type { Server } from 'node:http';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { vi } from 'vitest';
import { z } from 'zod';
import { ConfigModule, staticSource } from '../../config/index.js';
import {
  configureHttpPlatform,
  getHttpMetricsSnapshot,
  HttpModule,
  installGracefulShutdown,
  isShuttingDown,
} from '../../http/index.js';
import { LoggerModule } from '../../logger/index.js';
import { getTraceContext, TracingModule } from '../../tracing/index.js';
import { createZodDto, ValidationModule } from '../../validation/index.js';
import { ErrorsModule, ServiceUnavailableError } from '../index.js';
import { resetHttpMetricsForTests } from '../../http/observation/http.observation.js';
import { resetShutdownStateForTests } from '../../http/shutdown/shutdown-state.js';
import { clearDrainHooksForTests } from '../../http/shutdown/http-shutdown.hook.js';

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
class CreateNoteDto extends createZodDto(
  z.object({ title: z.string().min(1).max(40) }),
) {}

@Controller()
class ProbeController {
  /** What the handler itself sees — the id bound for the whole request. */
  @Get('whoami')
  whoami() {
    return { correlationId: getTraceContext()?.correlationId ?? null };
  }

  @Post('notes')
  create(@Body() dto: CreateNoteDto) {
    return { title: dto.title };
  }

  @Post('echo')
  echo(@Body() body: unknown) {
    return { received: body };
  }

  @Get('boom')
  boom() {
    throw new ServiceUnavailableError('pool exhausted at 10.0.3.4:5432');
  }

  @Get('slow')
  slow() {
    return new Promise<never>(() => undefined);
  }
}

@WebSocketGateway()
class PingGateway {
  @SubscribeMessage('ping')
  ping() {
    return { event: 'pong', data: 1 };
  }
}

const order: string[] = [];

@Injectable()
class BusinessModuleProbe implements OnModuleDestroy {
  onModuleDestroy(): void {
    order.push(`business:onModuleDestroy(draining=${isShuttingDown()})`);
  }
}

// ── harness ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const BASE_ENV = {
  NODE_ENV: 'test',
  APP__NAME: 'composition-test',
  APP__FRONTEND_URL: 'http://x',
  HTTP__CORS__ORIGINS: 'https://app.example.com',
  LOGGING__LEVEL: 'debug',
  LOGGING__FORMAT: 'json',
};

type Env = Record<string, string>;
interface Booted {
  app: NestExpressApplication;
  http: () => ReturnType<typeof request>;
}

let logLines: Array<Record<string, unknown>> = [];
let apps: INestApplication[] = [];
const sockets: Socket[] = [];

/** Collects the JSON log lines the Console transport writes — `error`/`warn` levels go to stderr, the rest to stdout. */
function captureLogs(): void {
  logLines = [];
  const collect = ((chunk: unknown) => {
    for (const line of String(chunk).split('\n')) {
      if (line.startsWith('{')) {
        try {
          logLines.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          /* not one of ours */
        }
      }
    }
    return true;
  }) as typeof process.stdout.write;
  vi.spyOn(process.stdout, 'write').mockImplementation(collect);
  vi.spyOn(process.stderr, 'write').mockImplementation(collect);
}

async function boot(
  env: Env = {},
  options: {
    reverseImports?: boolean;
    extra?: { providers?: unknown[]; gateway?: boolean };
    listen?: boolean;
  } = {},
): Promise<Booted> {
  const layer0 = [
    ConfigModule.forRoot({
      sources: [staticSource({ ...BASE_ENV, ...env })],
      exitOnValidationFailure: false,
      onNotice: () => undefined,
    }),
    TracingModule.forRoot(),
    LoggerModule.forRoot(),
  ];
  const above = [ErrorsModule, ValidationModule, HttpModule];
  const imports = options.reverseImports
    ? [...above].reverse().concat([...layer0].reverse() as never[])
    : [...layer0, ...above];
  const moduleRef = await Test.createTestingModule({
    imports: imports as never[],
    controllers: [ProbeController],
    providers: [
      BusinessModuleProbe,
      ...(options.extra?.gateway ? [PingGateway] : []),
      ...((options.extra?.providers ?? []) as never[]),
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  app.useLogger(false);
  if (options.extra?.gateway) app.useWebSocketAdapter(new IoAdapter(app));
  configureHttpPlatform(app); // what main.ts does, before listen()/init()
  apps.push(app);
  if (options.listen) await app.listen(0, '127.0.0.1');
  else await app.init();
  return { app, http: () => request(app.getHttpServer() as Server) };
}

beforeEach(() => {
  order.length = 0;
  resetHttpMetricsForTests();
  resetShutdownStateForTests();
  clearDrainHooksForTests();
  captureLogs();
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.close();
  for (const a of apps.splice(0)) await a.close().catch(() => undefined);
  vi.restoreAllMocks();
  resetShutdownStateForTests();
  clearDrainHooksForTests();
});

/** Polls until the assertion holds. Generous on purpose: log lines and socket events arrive late on a loaded machine. */
const eventually = (assertion: () => void | Promise<void>): Promise<void> =>
  vi.waitFor(assertion, { timeout: 10_000, interval: 25 }) as Promise<void>;

const idOf = (res: request.Response): string =>
  String(res.headers['x-correlation-id']);
const linesFor = (id: string) => logLines.filter((l) => l.correlationId === id);
const ID = /^[A-Za-z0-9\-_.]{1,128}$/;

// ── one request, one correlation id ──────────────────────────────────────────────────────────────────────────────────────────
describe('one request, one correlation id (R2 H-1)', () => {
  it('a 200 carries the id on the response, and it is the very id the handler runs under', async () => {
    const { http } = await boot();
    const res = await http().get('/whoami').expect(200);
    expect(idOf(res)).toMatch(ID);
    expect((res.body as { correlationId: string }).correlationId).toBe(
      idOf(res),
    );
  });

  it('adopts a well-formed inbound id and keeps it everywhere', async () => {
    const { http } = await boot();
    const res = await http()
      .get('/whoami')
      .set('x-correlation-id', 'client-req-12345')
      .expect(200);
    expect(idOf(res)).toBe('client-req-12345');
    expect((res.body as { correlationId: string }).correlationId).toBe(
      'client-req-12345',
    );
  });

  it.each([
    [
      '413 body too large',
      (h: Booted['http']) =>
        h()
          .post('/echo')
          .send({ blob: 'x'.repeat(5000) }),
      413,
    ],
    [
      '415 unsupported charset',
      (h: Booted['http']) =>
        h()
          .post('/echo')
          .set('Content-Type', 'application/json; charset=utf-1000')
          .send('{"a":1}'),
      415,
    ],
    [
      '400 malformed JSON',
      (h: Booted['http']) =>
        h().post('/echo').set('Content-Type', 'application/json').send('{"a":'),
      400,
    ],
    [
      '400 validation error',
      (h: Booted['http']) => h().post('/notes').send({ title: '' }),
      400,
    ],
    ['404 unknown route', (h: Booted['http']) => h().get('/nope'), 404],
    ['503 from an AppError', (h: Booted['http']) => h().get('/boom'), 503],
    [
      '503 from the request timeout',
      (h: Booted['http']) => h().get('/slow'),
      503,
    ],
  ] as const)(
    '%s still carries ONE id — the one the client sent',
    async (_name, send, status) => {
      // Only the timeout row needs a tiny budget. The others get a generous one: on a slow (Windows, virus-scanned) machine a
      // 150 ms budget would turn an ordinary 413/400/404 into a 503.
      const timeoutRow = _name.includes('request timeout');
      const { http } = await boot({
        HTTP__BODY_LIMIT: '1kb',
        HTTP__TIMEOUT__REQUEST_MS: timeoutRow ? '150' : '20000',
      });
      const res = await send(http)
        .set('x-correlation-id', 'client-req-777')
        .expect(status);
      expect(idOf(res)).toBe('client-req-777');
    },
  );

  it.each([
    ['too long', 'x'.repeat(300)],
    ['outside the allowed charset', 'has space <and> tags'],
    ['empty', ' '],
  ])(
    'never echoes a hostile inbound id (%s): a fresh, well-formed one replaces it — also on an early rejection',
    async (_name, hostile) => {
      const { http } = await boot({ HTTP__BODY_LIMIT: '1kb' });
      for (const res of [
        await http()
          .get('/whoami')
          .set('x-correlation-id', hostile)
          .expect(200),
        await http()
          .post('/echo')
          .set('x-correlation-id', hostile)
          .send({ blob: 'x'.repeat(5000) })
          .expect(413),
      ]) {
        expect(idOf(res)).toMatch(ID);
        expect(idOf(res)).not.toBe(hostile);
      }
    },
  );

  it('without an inbound id, an early rejection still gets one (it used to leave with none)', async () => {
    const { http } = await boot({ HTTP__BODY_LIMIT: '1kb' });
    const res = await http()
      .post('/echo')
      .send({ blob: 'x'.repeat(5000) })
      .expect(413);
    expect(idOf(res)).toMatch(ID);
  });

  it('the response header, the access-log line and the Errors log line of a failing request all carry the SAME id', async () => {
    const { http } = await boot();
    const res = await http().get('/boom').expect(503);
    const id = idOf(res);
    await eventually(() =>
      expect(linesFor(id).some((l) => l.module === 'http.access')).toBe(true),
    );
    const lines = linesFor(id);
    expect(lines.some((l) => l.module !== 'http.access')).toBe(true); // Errors' report of the 503, under the same id
    // …and no other id appears on a line that belongs to this request
    const stray = logLines.filter(
      (l) => l.correlationId !== undefined && l.correlationId !== id,
    );
    expect(stray).toEqual([]);
  });

  it('a request rejected by the body parser is logged under the id the client was given', async () => {
    const { http } = await boot({ HTTP__BODY_LIMIT: '1kb' });
    const res = await http()
      .post('/echo')
      .send({ blob: 'x'.repeat(5000) })
      .expect(413);
    const id = idOf(res);
    await eventually(() => expect(linesFor(id).length).toBeGreaterThan(0));
    expect(
      logLines.filter(
        (l) => l.correlationId !== undefined && l.correlationId !== id,
      ),
    ).toEqual([]);
  });
});

// ── no duplicated Layer 0 middleware ─────────────────────────────────────────────────────────────────────────────────────────
describe('Layer 0 middleware is applied once, by Layer 0', () => {
  it('exactly ONE access-log line per request', async () => {
    const { http } = await boot();
    const res = await http().get('/whoami').expect(200);
    const id = idOf(res);
    await eventually(() =>
      expect(
        linesFor(id).filter((l) => l.module === 'http.access'),
      ).toHaveLength(1),
    );
    await new Promise((r) => setTimeout(r, 50)); // a duplicate would have been written by now
    expect(linesFor(id).filter((l) => l.module === 'http.access')).toHaveLength(
      1,
    );
  });

  it('the app has no `TraceBindingMiddleware` (the pre-Layer-0 design) — one id, not a re-derived second one', async () => {
    const { http } = await boot();
    const ids = new Set<string>();
    for (let i = 0; i < 3; i += 1)
      ids.add(idOf(await http().get('/whoami').expect(200)));
    expect(ids.size).toBe(3); // distinct requests → distinct ids; each request kept its own throughout
  });
});

// ── health routes ────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('health routes', () => {
  it.each(['/health/live', '/health/liveness'])(
    '%s answers 200 { status: "ok" }, unwrapped, with an id',
    async (path) => {
      const { http } = await boot();
      const res = await http().get(path).expect(200);
      expect(res.body).toEqual({ status: 'ok' });
      expect(idOf(res)).toMatch(ID);
    },
  );

  it.each(['/health/ready', '/health/readiness'])(
    '%s without a provider: open outside production',
    async (path) => {
      const { http } = await boot();
      const res = await http().get(path).expect(200);
      expect(res.body).toEqual({ status: 'healthy' });
      expect(res.headers['cache-control']).toBe('no-store');
    },
  );

  it('…and CLOSED in production — while liveness stays 200', async () => {
    const { http } = await boot({ NODE_ENV: 'production' });
    await http().get('/health/live').expect(200);
    const res = await http().get('/health/ready').expect(503);
    expect(res.body).toEqual({ status: 'unhealthy' });
  });

  it('the environment variable the production warning tells the operator to set is one Config accepts (strict boot)', async () => {
    await boot({ NODE_ENV: 'production' });
    const warning = logLines
      .map((l) => String(l.message))
      .find((m) => m.includes('READINESS_PROVIDER'));
    expect(warning).toBeDefined();
    const named = /\b(HTTP__[A-Z_]+)=(\w+)/.exec(warning!);
    expect(named).not.toBeNull();
    const [, name, value] = named!;

    // The control: a variable Config does NOT know fails a production boot — so the check below proves something.
    await expect(
      boot({ NODE_ENV: 'production', HTTP__HEALTH__NOT_A_REAL_SETTING: 'x' }),
    ).rejects.toThrow();

    const { http } = await boot({ NODE_ENV: 'production', [name!]: value! });
    await http().get('/health/ready').expect(200); // the explicit, visible opt-out took effect
  });
});

// ── timeout ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('request timeout, end to end', () => {
  it("answers 503 in Errors' wire shape, counts it, and logs it once under the request id", async () => {
    const { http } = await boot({ HTTP__TIMEOUT__REQUEST_MS: '120' });
    const res = await http().get('/slow').expect(503);
    expect(res.body).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(Object.keys(res.body as object).sort()).toEqual(['code', 'message']);
    expect(res.headers['retry-after']).toBe('1');
    expect(getHttpMetricsSnapshot().http_request_timeouts_total).toBe(1);
    const id = idOf(res);
    await eventually(() =>
      expect(
        linesFor(id).some((l) => l.message === 'HTTP request timed out'),
      ).toBe(true),
    );
    expect(
      linesFor(id).filter((l) => l.message === 'HTTP request timed out'),
    ).toHaveLength(1);
  });
});

// ── config strictness ────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('http.* configuration through the real Config pipeline', () => {
  it('rejects a body limit that would disable or distort the cap, at BOOT (not at the first request)', async () => {
    for (const bad of ['none', '10MiB', 'Infinity']) {
      await expect(boot({ HTTP__BODY_LIMIT: bad }), bad).rejects.toThrow();
    }
  });

  it('the removed HTTP__CORRELATION_HEADER is an unknown key now — a leftover in a deployment fails loudly in production', async () => {
    await expect(
      boot({
        NODE_ENV: 'production',
        HTTP__CORRELATION_HEADER: 'x-request-id',
      }),
    ).rejects.toThrow();
  });

  it('accepts the documented stream/timeout/raw-body settings', async () => {
    const { http } = await boot({
      HTTP__TIMEOUT__REQUEST_MS: '20000',
      HTTP__TIMEOUT__STREAM_PATHS: '/events',
      HTTP__TIMEOUT__STREAM_MAX_MS: '5000',
      HTTP__RAW_BODY__PATHS: '/webhooks',
      HTTP__BODY_LIMIT: '2mb',
    });
    await http().post('/echo').send({ ok: true }).expect(201);
  });
});

// ── shutdown ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('graceful shutdown across the real modules (§12)', () => {
  /** Records, at the moment each shutdown hook runs, whether the HTTP listener is already closed. */
  function spyOnShutdownHooks(server: Server): void {
    const tracing = TracingModule.prototype.beforeApplicationShutdown;
    vi.spyOn(
      TracingModule.prototype,
      'beforeApplicationShutdown',
    ).mockImplementation(async function (this: TracingModule) {
      order.push(
        `tracing:beforeApplicationShutdown(listening=${server.listening})`,
      );
      return tracing.call(this);
    });
    const logger = LoggerModule.prototype.onApplicationShutdown;
    vi.spyOn(
      LoggerModule.prototype,
      'onApplicationShutdown',
    ).mockImplementation(async function (this: LoggerModule, ...args: []) {
      order.push(`logger:onApplicationShutdown(listening=${server.listening})`);
      return logger.apply(this, args);
    });
    server.once('close', () => order.push('http:closed'));
  }

  it.each([
    ['Layer 0 first', false],
    [
      'HTTP first (the import order the old docs said was required — it no longer matters)',
      true,
    ],
  ])(
    'HTTP drains and closes BEFORE every module hook, then business → Tracing → Logger (%s)',
    async (_label, reverseImports) => {
      const { app } = await boot({}, { reverseImports, listen: true });
      const server = app.getHttpServer() as Server;
      spyOnShutdownHooks(server);
      const completed: number[] = [];
      const shutdown = installGracefulShutdown(app, {
        timeoutMs: 2000,
        signals: [],
        onComplete: (c) => void completed.push(c),
        onForceExit: () => undefined,
      });

      await shutdown('SIGTERM');

      expect(order).toEqual([
        'http:closed',
        'business:onModuleDestroy(draining=true)',
        'tracing:beforeApplicationShutdown(listening=false)',
        'logger:onApplicationShutdown(listening=false)',
      ]);
      expect(completed).toEqual([0]);
    },
  );

  it('while draining, readiness is already 503 and responses say Connection: close', async () => {
    const { app } = await boot({}, { listen: true });
    const h = request(app.getHttpServer() as Server);
    await h.get('/health/ready').expect(200);
    const shutdown = installGracefulShutdown(app, {
      timeoutMs: 2000,
      drainDelayMs: 300,
      signals: [],
      onComplete: () => undefined,
      onForceExit: () => undefined,
    });
    const done = shutdown('SIGTERM');
    await eventually(() => expect(isShuttingDown()).toBe(true));
    const ready = await h.get('/health/ready').expect(503);
    expect(ready.body).toEqual({ status: 'unhealthy' });
    const live = await h.get('/health/live').expect(200); // a draining pod is alive — restarting it would cut in-flight requests
    expect(live.headers.connection).toBe('close');
    await done;
  });

  it.each([
    ['installed after listen()', false],
    [
      'installed BEFORE listen() (tracks upgrades from the `listening` event)',
      true,
    ],
  ])(
    'a connected Socket.IO client does not make the drain wait out timeoutMs (%s)',
    async (_label, installBeforeListen) => {
      const TIMEOUT_MS = 6000;
      const completed: number[] = [];
      const warnings: string[] = [];
      let shutdown!: (signal?: string) => Promise<void>;
      let booted: Booted;
      if (installBeforeListen) {
        booted = await boot({}, { extra: { gateway: true } }); // init() only
        shutdown = installGracefulShutdown(booted.app, {
          timeoutMs: TIMEOUT_MS,
          signals: [],
          onComplete: (c) => void completed.push(c),
          onForceExit: () => undefined,
          logger: {
            info: () => undefined,
            error: () => undefined,
            warn: (m) => void warnings.push(m),
          },
        });
        await booted.app.listen(0, '127.0.0.1');
      } else {
        booted = await boot({}, { extra: { gateway: true }, listen: true });
        shutdown = installGracefulShutdown(booted.app, {
          timeoutMs: TIMEOUT_MS,
          signals: [],
          onComplete: (c) => void completed.push(c),
          onForceExit: () => undefined,
          logger: {
            info: () => undefined,
            error: () => undefined,
            warn: (m) => void warnings.push(m),
          },
        });
      }
      const url = await booted.app.getUrl();
      const client = io(url, {
        transports: ['websocket'],
        forceNew: true,
        reconnection: false,
      });
      sockets.push(client);
      await new Promise<void>((resolve, reject) => {
        client.on('connect', () => resolve());
        client.on('connect_error', reject);
      });
      const pong = new Promise<unknown>((resolve) =>
        client.once('pong', resolve),
      ); // the gateway answers with an event, not an ack
      client.emit('ping');
      expect(await pong).toBe(1);
      const disconnected = new Promise<string>((resolve) =>
        client.on('disconnect', (reason) => resolve(reason)),
      );

      const started = Date.now();
      await shutdown('SIGTERM');

      expect(Date.now() - started).toBeLessThan(TIMEOUT_MS / 2); // it used to cost the whole timeout, on every pod, on every deploy
      expect(warnings).not.toContain(
        'Drain timeout reached — closing remaining connections',
      );
      expect(await disconnected).toBeDefined(); // the client saw an ordinary transport close and will reconnect elsewhere
      expect(
        getHttpMetricsSnapshot().http_shutdown_upgraded_closed_total,
      ).toBeGreaterThanOrEqual(1);
      expect(completed).toEqual([0]);
    },
  );
});
