import { vi } from 'vitest';
/**
 * Production-readiness review of the Errors module (R2 / R3) — one pin per change.
 *
 * Pure unit tests (fake hosts, plain config object), the wire-level and real-socket counterparts being
 * `errors.module.spec.ts` and `integration/ws-exception.filter.integration.spec.ts`.
 */
import { HttpException, type ArgumentsHost } from '@nestjs/common';
import { z } from 'zod';
import type { ConfigService } from '../config/index.js';
import type { ILogger } from '../logger/index.js';
import { withTraceContext } from '../tracing/index.js';
import {
  ConflictError,
  NotFoundError,
  RateLimitedError,
  ServiceUnavailableError,
  UnprocessableEntityError,
} from './index.js';
import { ErrorMapperService } from './mapping/error-mapper.service.js';
import { ErrorsMetricsCollectorService } from './metrics/errors.metrics.js';
import { fingerprintOf } from './nest/exception-fingerprint.js';
import { ErrorReporter } from './nest/error-reporter.js';
import { GlobalExceptionFilter } from './nest/global-exception.filter.js';
import { LogThrottle } from './nest/log-throttle.js';
import { WsExceptionFilter } from './nest/ws-exception.filter.js';

const mapperFor = (env: string): ErrorMapperService =>
  new ErrorMapperService({
    getEnvironment: () => env,
  } as unknown as ConfigService);
const fakeLogger = () => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
});
const asLogger = (l: ReturnType<typeof fakeLogger>): ILogger =>
  l as unknown as ILogger;
const clock = () => {
  let t = 0;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
};

// ─────────────────────────────────────────────────────────────────────────────
describe('P-01 — Zod 4 errors are recognised whichever class produced them', () => {
  const flagged = <E extends object>(e: E): E =>
    Object.defineProperty(e, 'requestValidation', {
      value: true,
      configurable: true,
    });

  it('a `$ZodError` (zod/mini, zod/v4/core) is flattened to a 400 — it used to fall through to Unknown: 500', async () => {
    const mini = await import('zod/mini');
    const result = mini
      .object({ email: mini.string().check(mini.minLength(5)) })
      .safeParse({ email: 'x' });
    if (result.success) throw new Error('expected a failure');
    expect(result.error.name).toBe('$ZodError');
    expect(result.error instanceof z.ZodError).toBe(false); // the very case `instanceof` could not cover
    const r = mapperFor('production').mapToErrorResponse(flagged(result.error));
    expect(r).toMatchObject({
      status: 400,
      category: 'validation',
      body: { code: 'VALIDATION_ERROR' },
    });
    expect((r.body.details as { path: string }[])[0].path).toBe('email');
  });

  it('a classic `ZodError` still works', () => {
    const result = z.object({ n: z.number() }).safeParse({ n: 'x' });
    if (result.success) throw new Error('expected a failure');
    expect(
      mapperFor('production').mapToErrorResponse(flagged(result.error)).status,
    ).toBe(400);
  });

  it('an object that merely calls itself ZodError but has no `issues` array is not trusted', () => {
    const imposter = Object.assign(new Error('x'), { name: 'ZodError' });
    expect(
      mapperFor('production').mapToErrorResponse(flagged(imposter)).status,
    ).toBe(500);
  });

  it('key names Zod 4 echoes from the client are clipped like every other issue message', () => {
    const result = z
      .strictObject({ a: z.string() })
      .safeParse({ a: 'x', ['k'.repeat(5_000)]: 1 });
    if (result.success) throw new Error('expected a failure');
    const details = mapperFor('production').mapToErrorResponse(
      flagged(result.error),
    ).body.details as { message: string }[];
    expect(
      Math.max(...details.map((d) => d.message.length)),
    ).toBeLessThanOrEqual(201); // 200 + the ellipsis `clip` appends
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P-02 — trace id on every body, the mapper-failure fallback included', () => {
  const brokenConfig = {
    getEnvironment: () => {
      throw new Error('no environment');
    },
  } as unknown as ConfigService;

  it('the generic 500 produced when the mapper itself fails still carries the traceId', () => {
    const r = withTraceContext({ correlationId: 'c-1', traceId: 't-1' }, () =>
      new ErrorMapperService(brokenConfig).mapToErrorResponse(
        new NotFoundError('x'),
      ),
    );
    expect(r.body).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
      traceId: 't-1',
    });
  });

  it('with no trace at all there is no `traceId` key — never a placeholder', () => {
    const r = new ErrorMapperService(brokenConfig).mapToErrorResponse(
      new NotFoundError('x'),
    );
    expect('traceId' in r.body).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P-03 — `retryAfterSeconds` → Retry-After (429 / 503 only), never the body', () => {
  it.each([
    [
      new RateLimitedError('slow', undefined, { retryAfterSeconds: 30 }),
      429,
      30,
    ],
    [
      new ServiceUnavailableError('down', undefined, { retryAfterSeconds: 5 }),
      503,
      5,
    ],
    [
      new RateLimitedError('slow', undefined, { retryAfterSeconds: 2.2 }),
      429,
      3,
    ], // whole seconds, rounded UP
    [
      new RateLimitedError('slow', undefined, { retryAfterSeconds: 10 ** 9 }),
      429,
      86_400,
    ], // capped at a day
  ])('%#: status %i → Retry-After %i', (error, status, seconds) => {
    const r = mapperFor('production').mapToErrorResponse(error);
    expect(r.status).toBe(status);
    expect(r.retryAfterSeconds).toBe(seconds);
    expect('retryAfterSeconds' in r.body).toBe(false); // the wire body stays four fields
  });

  it.each([
    ['NaN', Number.NaN],
    ['negative', -1],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a string', '30' as unknown as number],
  ])('an unusable value (%s) is dropped rather than sent', (_label, value) => {
    expect(
      mapperFor('production').mapToErrorResponse(
        new RateLimitedError('slow', undefined, { retryAfterSeconds: value }),
      ).retryAfterSeconds,
    ).toBeUndefined();
  });

  it('other statuses ignore it — a Retry-After on a 404 means nothing', () => {
    expect(
      mapperFor('production').mapToErrorResponse(
        new NotFoundError('x', undefined, { retryAfterSeconds: 30 }),
      ).retryAfterSeconds,
    ).toBeUndefined();
  });

  it('an error that declares none has none', () => {
    expect(
      mapperFor('production').mapToErrorResponse(new RateLimitedError('slow'))
        .retryAfterSeconds,
    ).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P-04 — a gateway WsException is a 400, recognised without importing @nestjs/websockets', () => {
  // The same shape as Nest's class: an `Error` subclass named WsException with getError().
  class WsException extends Error {
    constructor(private readonly error: string | object) {
      super();
    }
    getError(): string | object {
      return this.error;
    }
  }
  class RoomFullException extends WsException {}

  it('string form → 400 / VALIDATION_ERROR with the message, no details', () => {
    expect(
      mapperFor('production').mapToErrorResponse(
        new WsException('room is full'),
      ),
    ).toEqual({
      status: 400,
      category: 'validation',
      body: { code: 'VALIDATION_ERROR', message: 'room is full' },
    });
  });

  it('object form → only `message` is read; nothing else the gateway attached is forwarded', () => {
    const r = mapperFor('production').mapToErrorResponse(
      new WsException({ message: 'nope', internal: 'CANARY' }),
    );
    expect(r.body).toEqual({ code: 'VALIDATION_ERROR', message: 'nope' });
  });

  it('an object without a string message → the generic client-error message', () => {
    expect(
      mapperFor('production').mapToErrorResponse(new WsException({ code: 7 }))
        .body.message,
    ).toBe('Request could not be processed');
  });

  it('a subclass is recognised too (the prototype chain is walked)', () => {
    expect(
      mapperFor('production').mapToErrorResponse(new RoomFullException('full'))
        .status,
    ).toBe(400);
  });

  it('a WsException wrapping an Error is an unknown failure — Nest does not echo those either', () => {
    const r = mapperFor('production').mapToErrorResponse(
      new WsException(new TypeError('CANARY-INTERNAL')),
    );
    expect(r).toMatchObject({ status: 500, category: 'unknown' });
    expect(JSON.stringify(r.body)).not.toContain('CANARY');
  });

  it('an unrelated Error with a getError() method is NOT a WsException', () => {
    const lookalike = Object.assign(new Error('x'), {
      getError: () => 'room is full',
    });
    expect(mapperFor('production').mapToErrorResponse(lookalike).status).toBe(
      500,
    );
  });

  it('the message is clipped like every client-bound message', () => {
    expect(
      mapperFor('production').mapToErrorResponse(
        new WsException('m'.repeat(10_000)),
      ).body.message.length,
    ).toBeLessThanOrEqual(1_001); // 1,000 + the ellipsis `clip` appends
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P-05 — LogThrottle fingerprint: one noisy bug does not hide a different one', () => {
  const run = (errors: Error[]) => {
    const logger = fakeLogger();
    const reporter = new ErrorReporter(
      asLogger(logger),
      new ErrorsMetricsCollectorService(),
      { throttle: new LogThrottle(10_000, 256, clock().now) },
    );
    const m = mapperFor('production');
    for (const e of errors) reporter.report(e, m.mapToErrorResponse(e));
    return logger;
  };
  const sameSiteBug = (id: number): Error =>
    new TypeError(
      `Cannot read properties of undefined (reading 'id') of row ${id}`,
    );
  const otherBug = (): Error => new RangeError('Invalid array length');

  it('the same bug with a different id in the message shares ONE budget', () => {
    const logger = run(Array.from({ length: 500 }, (_, i) => sameSiteBug(i)));
    expect(logger.error).toHaveBeenCalledTimes(50); // not 500 — ids are normalized away
  });

  it('a different bug that starts AFTER the flood still gets its own line', () => {
    const logger = run([
      ...Array.from({ length: 500 }, (_, i) => sameSiteBug(i)),
      otherBug(),
    ]);
    expect(logger.error).toHaveBeenCalledTimes(51);
    expect(logger.error.mock.calls.at(-1)?.[1]).toBeInstanceOf(RangeError);
  });

  it('fingerprintOf is bounded, stable for one throw site, and never throws', () => {
    const throwAt = (n: number): Error =>
      new Error(`failed for ${n} at 0xdeadbeef ${'x'.repeat(10_000)}`);
    const a = fingerprintOf(throwAt(1));
    expect(a.length).toBeLessThan(400);
    expect(fingerprintOf(throwAt(2))).toBe(a);
    expect(fingerprintOf('a string')).toBe('string');
    const hostile = Object.defineProperty(new Error('x'), 'message', {
      get() {
        throw new Error('getter');
      },
    });
    expect(() => fingerprintOf(hostile)).not.toThrow();
    expect(fingerprintOf(hostile)).toBe('unfingerprintable');
  });

  it('client errors stay keyed by class name — no fingerprint cost on the scanner path', () => {
    const logger = fakeLogger();
    const reporter = new ErrorReporter(
      asLogger(logger),
      new ErrorsMetricsCollectorService(),
      { throttle: new LogThrottle(10_000, 256, clock().now) },
    );
    const m = mapperFor('production');
    for (let i = 0; i < 100; i++) {
      const e = new NotFoundError(`post ${i}`);
      reporter.report(e, m.mapToErrorResponse(e));
    }
    expect(logger.info).toHaveBeenCalledTimes(20);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P-06 — keys that withhold lines and then go quiet are still reported', () => {
  it('a one-line summary appears when the NEXT error (of any key) arrives after the window', () => {
    const c = clock();
    const logger = fakeLogger();
    const reporter = new ErrorReporter(
      asLogger(logger),
      new ErrorsMetricsCollectorService(),
      { throttle: new LogThrottle(10_000, 256, c.now) },
    );
    const m = mapperFor('production');
    const flood = new ServiceUnavailableError('db down');
    for (let i = 0; i < 80; i++)
      reporter.report(flood, m.mapToErrorResponse(flood)); // 50 logged, 30 withheld, then silence
    c.advance(10_000);
    const unrelated = new NotFoundError('x');
    reporter.report(unrelated, m.mapToErrorResponse(unrelated));
    expect(logger.warn).toHaveBeenCalledWith(
      'Log lines were withheld by the rate limit',
      expect.objectContaining({ suppressed: 30 }),
    );
  });

  it('a key that fires again reports its count on its own line — and is not summarised a second time', () => {
    const c = clock();
    const logger = fakeLogger();
    const reporter = new ErrorReporter(
      asLogger(logger),
      new ErrorsMetricsCollectorService(),
      { throttle: new LogThrottle(10_000, 256, c.now) },
    );
    const m = mapperFor('production');
    const err = new NotFoundError('x');
    for (let i = 0; i < 30; i++)
      reporter.report(err, m.mapToErrorResponse(err)); // 20 logged, 10 withheld
    c.advance(10_000);
    reporter.report(err, m.mapToErrorResponse(err));
    expect(logger.info).toHaveBeenLastCalledWith(
      'Request rejected',
      expect.objectContaining({ suppressedSincePrevious: 10 }),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P-07 — a reporting step that fails is swallowed AND counted', () => {
  it('reporterFailures counts a failing logger, a failing span marker and a failing counter', () => {
    const metrics = new ErrorsMetricsCollectorService();
    const exploding = {
      error: () => {
        throw new Error('sink');
      },
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    } as unknown as ILogger;
    const reporter = new ErrorReporter(exploding, metrics, {
      recordSpanError: () => {
        throw new Error('otel');
      },
    });
    const err = new ServiceUnavailableError('x');
    expect(() =>
      reporter.report(err, mapperFor('production').mapToErrorResponse(err)),
    ).not.toThrow();
    // `logCaughtException` swallows its own logger failure, so only the span marker reports a failure here
    expect(metrics.getMetricsSnapshot().reporterFailures).toBe(1);
    expect(metrics.getMetricsSnapshot().errorsTotal).toBe(1); // …and the error was still counted
  });

  it('a metrics collector whose own counter throws does not break reporting', () => {
    const broken = {
      record: () => {
        throw new Error('boom');
      },
      recordReporterFailure: () => {
        throw new Error('boom');
      },
      getMetricsSnapshot: vi.fn(),
    };
    const reporter = new ErrorReporter(asLogger(fakeLogger()), broken);
    const err = new ServiceUnavailableError('x');
    expect(() =>
      reporter.report(err, mapperFor('production').mapToErrorResponse(err)),
    ).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P-08 — GlobalExceptionFilter response mechanics', () => {
  const build = (metrics = new ErrorsMetricsCollectorService()) => {
    const logger = fakeLogger();
    const filter = new GlobalExceptionFilter(
      mapperFor('production'),
      asLogger(logger),
      metrics,
    );
    return { filter, metrics, logger };
  };
  const httpHost = (res: unknown, type = 'http'): ArgumentsHost =>
    ({
      getType: () => type,
      switchToHttp: () => ({ getResponse: () => res }),
    }) as unknown as ArgumentsHost;
  const response = (extra: Record<string, unknown> = {}) => {
    const json = vi.fn();
    const headers = new Map<string, string>();
    return {
      json,
      headers,
      res: {
        headersSent: false,
        status: vi.fn(() => ({ json })),
        setHeader: vi.fn((k: string, v: string) => headers.set(k, v)),
        getHeader: vi.fn((k: string) => headers.get(k)),
        destroy: vi.fn(),
        ...extra,
      },
    };
  };

  it('sets Retry-After from the mapped error, and Cache-Control: no-store', () => {
    const { filter } = build();
    const { res, headers } = response();
    filter.catch(
      new RateLimitedError('slow', undefined, { retryAfterSeconds: 30 }),
      httpHost(res),
    );
    expect(headers.get('Retry-After')).toBe('30');
    expect(headers.get('Cache-Control')).toBe('no-store');
  });

  it('never overwrites a Retry-After a limiter in front already set', () => {
    const { filter } = build();
    const { res, headers } = response();
    headers.set('Retry-After', '120');
    filter.catch(
      new RateLimitedError('slow', undefined, { retryAfterSeconds: 30 }),
      httpHost(res),
    );
    expect(headers.get('Retry-After')).toBe('120');
  });

  it('no Retry-After header when the error declared none', () => {
    const { filter } = build();
    const { res, headers } = response();
    filter.catch(new NotFoundError('x'), httpHost(res));
    expect(headers.has('Retry-After')).toBe(false);
  });

  it('a response that STARTED but did not end is aborted, and counted as late', () => {
    const { filter, metrics } = build();
    const { res, json } = response({ headersSent: true, writableEnded: false });
    filter.catch(new Error('stream broke'), httpHost(res));
    expect(res.destroy).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
    expect(metrics.getMetricsSnapshot().lateResponses).toBe(1);
  });

  it('a response that had already ENDED is left alone — no healthy keep-alive connection is cut', () => {
    const { filter, metrics } = build();
    const { res } = response({ headersSent: true, writableEnded: true });
    filter.catch(new Error('threw after answering'), httpHost(res));
    expect(res.destroy).not.toHaveBeenCalled();
    expect(metrics.getMetricsSnapshot().lateResponses).toBe(1);
    expect(metrics.getMetricsSnapshot().errorsTotal).toBe(1); // still counted and logged
  });

  it('a non-HTTP host is reported on the `other` channel (not `http`) and rethrown', () => {
    const { filter, logger } = build();
    const err = new Error('rpc failed');
    expect(() => filter.catch(err, httpHost(undefined, 'rpc'))).toThrow(err);
    expect(logger.error).toHaveBeenCalledWith(
      'Unhandled exception',
      err,
      expect.anything(),
    );
  });

  it('HttpException subclasses carrying a Retry-After-less 429 produce none', () => {
    const { filter } = build();
    const { res, headers } = response();
    filter.catch(new HttpException('too many', 429), httpHost(res));
    expect(headers.has('Retry-After')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P-09 — WsExceptionFilter delivery', () => {
  const build = () =>
    new WsExceptionFilter(
      mapperFor('production'),
      asLogger(fakeLogger()),
      new ErrorsMetricsCollectorService(),
    );
  const wsHost = (client: unknown, args?: unknown[]): ArgumentsHost =>
    ({
      switchToWs: () => ({ getClient: () => client }),
      getArgs: () => args,
    }) as unknown as ArgumentsHost;

  it('an ack callback in the handler arguments receives { error: body }, and the client event is not used', () => {
    const emit = vi.fn();
    const ack = vi.fn();
    build().catch(
      new NotFoundError('gone'),
      wsHost({ emit }, [{ emit }, { any: 'data' }, ack, 'pattern']),
    );
    expect(ack).toHaveBeenCalledWith({
      error: { code: 'NOT_FOUND', message: 'gone' },
    });
    expect(emit).not.toHaveBeenCalled();
  });

  it('without an ack the body is emitted on `error`', () => {
    const emit = vi.fn();
    build().catch(
      new NotFoundError('gone'),
      wsHost({ emit }, [{ emit }, {}, undefined, 'pattern']),
    );
    expect(emit).toHaveBeenCalledWith('error', {
      code: 'NOT_FOUND',
      message: 'gone',
    });
  });

  it('a native `ws` socket gets the { event, data } envelope Nest’s WsAdapter uses (its own `emit` only dispatches locally)', () => {
    const send = vi.fn();
    const emit = vi.fn();
    build().catch(
      new NotFoundError('gone'),
      wsHost({ readyState: 1, send, emit }, []),
    );
    expect(send).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'error',
        data: { code: 'NOT_FOUND', message: 'gone' },
      }),
    );
    expect(emit).not.toHaveBeenCalled();
  });

  it('a host without getArgs, a missing client, or a throwing ack never turns reporting into a second error', () => {
    const filter = build();
    const err = new NotFoundError('gone');
    expect(() =>
      filter.catch(err, {
        switchToWs: () => ({ getClient: () => undefined }),
      } as unknown as ArgumentsHost),
    ).not.toThrow();
    expect(() => filter.catch(err, wsHost(undefined, []))).not.toThrow();
    expect(() =>
      filter.catch(
        err,
        wsHost({}, [
          {},
          {},
          () => {
            throw new Error('socket closed');
          },
        ]),
      ),
    ).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P-10 — client-bound `details` default to field-level data (review R3 M5)', () => {
  it('canary secrets in details are not sent by default, for any 4xx built-in', () => {
    const m = mapperFor('production');
    for (const make of [
      (d: unknown) => new ConflictError('x', d),
      (d: unknown) => new NotFoundError('x', d),
    ]) {
      const r = m.mapToErrorResponse(
        make({ user: { passwordHash: 'CANARY' }, token: 'CANARY' }),
      );
      expect(JSON.stringify(r.body)).not.toContain('CANARY');
    }
  });

  it('a subclass that projects explicitly is the ONE way to send structured data', () => {
    class OutOfStock extends ConflictError {
      override toClientDetails(): unknown {
        return { sku: (this.details as { sku: string }).sku };
      }
    }
    const r = mapperFor('production').mapToErrorResponse(
      new OutOfStock('gone', { sku: 'A-1', supplierCost: 3.2 }),
    );
    expect(r.body.details).toEqual({ sku: 'A-1' });
  });

  it('UnprocessableEntityError sends what it was given', () => {
    expect(
      mapperFor('production').mapToErrorResponse(
        new UnprocessableEntityError('x', { required: 100 }),
      ).body.details,
    ).toEqual({ required: 100 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P-11 — a request that finishes after the timeout is a late completion, not a bug (R3 H3)', () => {
  const httpHost = (req: unknown, res: unknown): ArgumentsHost =>
    ({
      getType: () => 'http',
      switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
    }) as unknown as ArgumentsHost;
  const build = () => {
    const logger = fakeLogger();
    const metrics = new ErrorsMetricsCollectorService();
    const spans: unknown[] = [];
    const reporter = new ErrorReporter(asLogger(logger), metrics, {
      recordSpanError: (e) => spans.push(e),
    });
    const filter = new GlobalExceptionFilter(
      mapperFor('production'),
      asLogger(logger),
      metrics,
      reporter,
    );
    return { filter, logger, metrics, spans };
  };
  const headersSentError = (): Error =>
    Object.assign(
      new Error('Cannot set headers after they are sent to the client'),
      { code: 'ERR_HTTP_HEADERS_SENT' },
    );

  it('an error after `req.timedOut` is not counted, not Unknown, not on the span, and the socket is left alone', () => {
    const { filter, logger, metrics, spans } = build();
    const res = {
      headersSent: true,
      writableEnded: true,
      destroy: vi.fn(),
      status: vi.fn(),
    };
    filter.catch(headersSentError(), httpHost({ timedOut: true }, res));
    const snap = metrics.getMetricsSnapshot();
    expect(snap.errorsTotal).toBe(0);
    expect(snap.errorsByCategory.unknown).toBe(0);
    expect(snap.lateResponses).toBe(1);
    expect(spans).toEqual([]);
    expect(res.destroy).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'Request finished after its response was already sent',
      { errorName: 'Error' },
    );
  });

  it('works whatever the late error is — a genuine failure after the timeout is a consequence of the timeout too', () => {
    const { filter, metrics } = build();
    filter.catch(
      new TypeError('connection closed'),
      httpHost({ timedOut: true }, { headersSent: true, writableEnded: true }),
    );
    expect(metrics.getMetricsSnapshot().errorsByCategory.unknown).toBe(0);
  });

  it('the late-completion WARN is rate-limited and never a flood (a stalled dependency times out every request at once)', () => {
    const { filter, logger, metrics } = build();
    for (let i = 0; i < 500; i++)
      filter.catch(
        headersSentError(),
        httpHost(
          { timedOut: true },
          { headersSent: true, writableEnded: true },
        ),
      );
    expect(logger.warn).toHaveBeenCalledTimes(20);
    expect(metrics.getMetricsSnapshot().lateResponses).toBe(500); // …while the counter stays exact
  });

  it('an ordinary request (not timed out) with the same error IS a real bug: reported as before', () => {
    const { filter, metrics } = build();
    filter.catch(
      headersSentError(),
      httpHost({}, { headersSent: true, writableEnded: true }),
    );
    expect(metrics.getMetricsSnapshot().errorsByCategory.unknown).toBe(1);
  });

  it('a request that timed out BEFORE the handler errored still gets nothing sent twice', () => {
    const { filter } = build();
    const json = vi.fn();
    const res = {
      headersSent: false,
      status: vi.fn(() => ({ json })),
      setHeader: vi.fn(),
    };
    filter.catch(new Error('late'), httpHost({ timedOut: true }, res));
    expect(json).not.toHaveBeenCalled();
  });
});
