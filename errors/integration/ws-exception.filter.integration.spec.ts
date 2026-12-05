/**
 * WebSocket gateways × Errors — probed with a REAL socket.io client against the installed Nest (Nest 12).
 *
 * Pins, on the real transport:
 *  - `@UseFilters(WsExceptionFilter)` answers an un-acknowledged message on the `error` event with the four-field body;
 *  - an ACKNOWLEDGED message (`emitWithAck`) is answered through the ack as `{ error: body }` — before this the client's
 *    promise hung until its own timeout;
 *  - a gateway's deliberate `WsException` is a 400, not an Unknown 500 (and does not bump `errorsByCategory.unknown`);
 *  - every gateway's filter shares the ONE application reporter (one log budget);
 *  - what `APP_FILTER` does and does not do for gateways on this Nest — so the doc comment in `ws-exception.filter.ts`
 *    stays true, or this file turns red when a Nest upgrade changes it.
 */
import { Injectable, UseFilters, type INestApplication } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { Test } from '@nestjs/testing';
import {
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WsException,
} from '@nestjs/websockets';
import { io, type Socket } from 'socket.io-client';
import { vi } from 'vitest';
import { ConfigModule, staticSource } from '../../config/index.js';
import { LoggerModule } from '../../logger/index.js';
import { TracingModule } from '../../tracing/index.js';
import { NotFoundError, ServiceUnavailableError } from '../domain/app-error.js';
import { ErrorsModule } from '../errors.module.js';
import { ERROR_REPORTER, ERRORS_METRICS_COLLECTOR } from '../errors.tokens.js';
import type { ErrorsMetricsCollector } from '../metrics/errors.metrics.js';
import { ErrorReporter } from '../nest/error-reporter.js';
import { WsExceptionFilter } from '../nest/ws-exception.filter.js';

@Injectable()
class Explode {
  run(kind: string): never {
    switch (kind) {
      case 'app':
        throw new NotFoundError('Post not found', [
          { path: 'postId', message: 'no such post' },
        ]);
      case 'ws':
        throw new WsException('not allowed in this room');
      case 'ws-object':
        throw new WsException({
          message: 'object form',
          internal: 'CANARY-INTERNAL',
        });
      case 'infra':
        throw new ServiceUnavailableError('redis-internal:6379 refused', {
          password: 'CANARY-PASSWORD',
        });
      default:
        throw new Error('CANARY-BUG column "ssn" does not exist');
    }
  }
}

@UseFilters(WsExceptionFilter)
@WebSocketGateway({ namespace: 'filtered' })
class FilteredGateway {
  constructor(private readonly explode: Explode) {}
  @SubscribeMessage('boom') boom(@MessageBody() kind: string) {
    return this.explode.run(kind);
  }
  @SubscribeMessage('ok') ok(@MessageBody() v: number) {
    return { event: 'okay', data: v + 1 };
  }
}

@UseFilters(WsExceptionFilter)
@WebSocketGateway({ namespace: 'filtered-too' })
class SecondFilteredGateway {
  constructor(private readonly explode: Explode) {}
  @SubscribeMessage('boom') boom(@MessageBody() kind: string) {
    return this.explode.run(kind);
  }
}

/** No `@UseFilters`: shows what the application-wide `APP_FILTER` does for a gateway on this Nest. */
@WebSocketGateway({ namespace: 'bare' })
class BareGateway {
  constructor(private readonly explode: Explode) {}
  @SubscribeMessage('boom') boom(@MessageBody() kind: string) {
    return this.explode.run(kind);
  }
}

let app: INestApplication;
let url: string;
let metrics: ErrorsMetricsCollector;
const open: Socket[] = [];

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        sources: [
          staticSource({
            NODE_ENV: 'production',
            APP__NAME: 'ws-test',
            APP__FRONTEND_URL: 'http://x',
          }),
        ],
        exitOnValidationFailure: false,
        onNotice: () => undefined,
      }),
      TracingModule.forRoot(),
      LoggerModule.forRoot(),
      ErrorsModule,
    ],
    providers: [Explode, FilteredGateway, SecondFilteredGateway, BareGateway],
  }).compile();
  app = moduleRef.createNestApplication();
  app.useLogger(false);
  app.useWebSocketAdapter(new IoAdapter(app));
  await app.listen(0, '127.0.0.1');
  url = await app.getUrl();
  metrics = app.get<ErrorsMetricsCollector>(ERRORS_METRICS_COLLECTOR);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await app.close();
});

afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

const connect = (namespace: string): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const socket = io(`${url}/${namespace}`, {
      transports: ['websocket'],
      forceNew: true,
    });
    open.push(socket);
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });

/** Sends without an ack and resolves with the first `error` event (the filter) — or rejects after 1.5 s. */
const errorEventFor = (socket: Socket, kind: string): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no 'error' event for '${kind}' within 1.5s`)),
      1500,
    );
    socket.once('error', (body: unknown) => {
      clearTimeout(timer);
      resolve(body);
    });
    socket.emit('boom', kind);
  });

describe('WsExceptionFilter on a real socket.io transport', () => {
  it('an un-acknowledged failure arrives on the `error` event as the four-field body', async () => {
    const socket = await connect('filtered');
    expect(await errorEventFor(socket, 'app')).toEqual({
      code: 'NOT_FOUND',
      message: 'Post not found',
      details: [{ path: 'postId', message: 'no such post' }],
    });
  });

  it('an ACKNOWLEDGED failure is answered through the ack as { error: body } — the client does not hang', async () => {
    const socket = await connect('filtered');
    const reply = await socket.timeout(1500).emitWithAck('boom', 'app');
    expect(reply).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Post not found',
        details: [{ path: 'postId', message: 'no such post' }],
      },
    });
  });

  it('with an ack, the error is delivered ONCE — it is not also emitted on `error`', async () => {
    const socket = await connect('filtered');
    const events = vi.fn();
    socket.on('error', events);
    await socket.timeout(1500).emitWithAck('boom', 'app');
    await new Promise((r) => setTimeout(r, 100));
    expect(events).not.toHaveBeenCalled();
  });

  it('a successful acknowledged message is untouched', async () => {
    const socket = await connect('filtered');
    const events = vi.fn();
    socket.on('okay', events);
    socket.emit('ok', 41);
    await vi.waitFor(() => expect(events).toHaveBeenCalledWith(42));
  });

  it("a gateway's `throw new WsException('…')` is a 400 with its own message — not an unknown 500", async () => {
    const before = metrics.getMetricsSnapshot();
    const socket = await connect('filtered');
    const reply = await socket.timeout(1500).emitWithAck('boom', 'ws');
    expect(reply).toEqual({
      error: { code: 'VALIDATION_ERROR', message: 'not allowed in this room' },
    });
    const after = metrics.getMetricsSnapshot();
    expect(after.errorsByCategory.unknown).toBe(
      before.errorsByCategory.unknown,
    ); // an expected rejection is not a bug signal
    expect(after.errorsByStatus[400]).toBe(
      (before.errorsByStatus[400] ?? 0) + 1,
    );
  });

  it('an object-form WsException forwards only its message — nothing else the gateway attached', async () => {
    const reply = await (
      await connect('filtered')
    )
      .timeout(1500)
      .emitWithAck('boom', 'ws-object');
    expect(reply).toEqual({
      error: { code: 'VALIDATION_ERROR', message: 'object form' },
    });
    expect(JSON.stringify(reply)).not.toContain('CANARY');
  });

  it('a 5xx and an unknown bug leak nothing in production, over the ack and over the event', async () => {
    const socket = await connect('filtered');
    for (const kind of ['infra', 'bug']) {
      const viaAck = await socket.timeout(1500).emitWithAck('boom', kind);
      const viaEvent = await errorEventFor(socket, kind);
      for (const wire of [JSON.stringify(viaAck), JSON.stringify(viaEvent)])
        expect(wire).not.toMatch(/CANARY|redis-internal|ssn/);
    }
    expect(await socket.timeout(1500).emitWithAck('boom', 'bug')).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  });

  it('the filter Nest builds for a gateway holds the application reporter — one log budget, not one per @UseFilters site', () => {
    const shared = app.get<ErrorReporter>(ERROR_REPORTER);
    expect(shared).toBeInstanceOf(ErrorReporter);
    const filter = app.get(WsExceptionFilter, { strict: false }) as unknown as {
      reporter: unknown;
    };
    expect(filter.reporter).toBe(shared);
  });

  it('metrics count gateway errors exactly, through the same collector as HTTP', async () => {
    const before = metrics.getMetricsSnapshot().errorsTotal;
    const socket = await connect('filtered-too');
    await socket
      .timeout(1500)
      .emitWithAck('boom', 'app')
      .catch(() => undefined);
    await errorEventFor(socket, 'app');
    expect(metrics.getMetricsSnapshot().errorsTotal).toBe(before + 2);
  });
});

describe('APP_FILTER and gateways (Nest 12) — documented so an upgrade that changes it is noticed', () => {
  it('a gateway WITHOUT @UseFilters(WsExceptionFilter) is not answered by the global HTTP filter', async () => {
    const socket = await connect('bare');
    const answered = vi.fn();
    socket.on('error', answered);
    socket.on('exception', answered); // Nest's own BaseWsExceptionFilter event
    socket.emit('boom', 'app');
    await vi.waitFor(() => expect(answered).toHaveBeenCalled(), {
      timeout: 1500,
    });
    // Nest's default filter answered on `exception` ({ status: 'error', message }) — NOT our four-field body on `error`
    const [payload] = answered.mock.calls[0] as [Record<string, unknown>];
    expect(payload).toHaveProperty('status', 'error');
    expect(payload).not.toHaveProperty('code');
  });
});
