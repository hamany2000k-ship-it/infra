import { vi } from 'vitest';
/**
 * Post-review hardening (H-01 … H-10) — pins every behaviour change made after the architecture / security /
 * production-readiness review, each against the finding that motivated it.
 *
 * Pure unit tests: the mapper is built with a plain config object and the filters with fake hosts, so none of
 * this needs a Nest application, Config, Logger or Tracing to boot. (The wire-level counterparts live in
 * `errors.module.spec.ts`, `review-regressions.spec.ts` and `integration/validation-pipe.integration.spec.ts`.)
 */
import { BadRequestException, type ArgumentsHost } from '@nestjs/common';
import { z, ZodError } from 'zod';
import type { ConfigService } from '../config/index.js';
import type { ILogger } from '../logger/index.js';
import {
  AppError,
  BadGatewayError,
  ConflictError,
  GoneError,
  NotFoundError,
  PreconditionFailedError,
  RateLimitedError,
  ServiceUnavailableError,
  TimeoutError,
  UnprocessableEntityError,
  ValidationError,
} from './index.js';
import { mapHttpExceptionStatus } from './mapping/http-exception-status.map.js';
import { ErrorMapperService } from './mapping/error-mapper.service.js';
import type { MappedError } from './mapping/error-mapper.port.js';
import {
  ErrorsMetricsCollectorService,
  MAX_DISTINCT_CODES,
  OVERFLOW_CODE,
} from './metrics/errors.metrics.js';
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

/** A controllable clock for the throttle (milliseconds). */
const clock = (start = 0) => {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
};

// ─────────────────────────────────────────────────────────────────────────────
describe('H-01 — only a REQUEST-origin ZodError is a 400 (review F-01)', () => {
  // This module may not import Validation or API Infrastructure (same layer — architecture §1), so the contract is
  // exercised from Errors' side only: a ZodError either carries the plain `requestValidation` property or it does not.
  // Each producer pins ITS side in its own spec (`validation/pipes`, `validation/validate`,
  // `api-infrastructure/decorators/pagination-params.decorator.spec.ts`); the real pipe → real filter agreement is
  // pinned by `integration/validation-pipe.integration.spec.ts`.
  const Schema = z.object({ title: z.string().min(3) });
  const failure = (): ZodError => {
    const r = Schema.safeParse({ title: 'x' });
    if (r.success) throw new Error('expected a failure');
    return r.error;
  };
  const asRequestOrigin = <E extends object>(e: E): E =>
    Object.defineProperty(e, 'requestValidation', {
      value: true,
      enumerable: false,
      configurable: true,
    });

  it('a flagged ZodError becomes the 400 VALIDATION_ERROR body, category validation', () => {
    const r = mapperFor('production').mapToErrorResponse(
      asRequestOrigin(failure()),
    );
    expect(r).toMatchObject({
      status: 400,
      category: 'validation',
      body: { code: 'VALIDATION_ERROR', message: 'Validation failed' },
    });
    expect((r.body.details as { path: string }[])[0].path).toBe('title');
  });

  it('an UNFLAGGED ZodError (application code parsing an upstream payload, a DB row, a job) is NOT a client error: 500, unknown', () => {
    const r = mapperFor('production').mapToErrorResponse(failure());
    expect(r).toMatchObject({
      status: 500,
      category: 'unknown',
      body: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
    expect(r.body.details).toBeUndefined(); // the issues stay in the LOG, not on the wire
  });

  it('the flag must be exactly `true` — a truthy look-alike does not count', () => {
    const e = failure();
    Object.defineProperty(e, 'requestValidation', { value: 'yes' });
    expect(mapperFor('production').mapToErrorResponse(e).status).toBe(500);
  });

  it('a ZodError-shaped object from another zod copy is a 400 only if flagged — the flag, not class identity, is the contract', () => {
    const like = (flag: boolean) =>
      Object.assign(new Error('x'), {
        name: 'ZodError',
        issues: [{ path: ['a'], message: 'bad' }],
        ...(flag ? { requestValidation: true } : {}),
      });
    expect(mapperFor('production').mapToErrorResponse(like(true)).status).toBe(
      400,
    );
    expect(mapperFor('production').mapToErrorResponse(like(false)).status).toBe(
      500,
    );
  });

  it('an unflagged ZodError is logged at ERROR as an unhandled exception and counted as unknown (the "real bug" signal)', () => {
    const logger = fakeLogger();
    const metrics = new ErrorsMetricsCollectorService();
    const err = new ZodError([
      { code: 'custom', path: ['price'], message: 'bad upstream payload' },
    ]);
    new ErrorReporter(asLogger(logger), metrics).report(
      err,
      mapperFor('production').mapToErrorResponse(err),
    );
    expect(logger.error).toHaveBeenCalledWith('Unhandled exception', err, {
      code: 'INTERNAL_ERROR',
      status: 500,
    });
    expect(metrics.getMetricsSnapshot().errorsByCategory.unknown).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('H-02 — a 5xx AppError message is server-side text unless the class opts in (review F-04)', () => {
  const leaky = (Cls: new (m: string, d?: unknown) => AppError) =>
    new Cls('Redis 10.0.3.4:6379 refused: ECONNREFUSED', { host: '10.0.3.4' });

  it.each([
    ['production', 'Service unavailable'],
    ['staging', 'Service unavailable'],
  ])(
    '%s: a 503 AppError carries the fixed message, never the author-written one',
    (env, expected) => {
      const r = mapperFor(env).mapToErrorResponse(
        leaky(ServiceUnavailableError),
      );
      expect(r.status).toBe(503);
      expect(r.body.message).toBe(expected);
      expect(JSON.stringify(r.body)).not.toContain('10.0.3.4');
    },
  );

  it('each 5xx status gets its own fixed wording; the stable `code` is untouched', () => {
    const m = mapperFor('production');
    expect(m.mapToErrorResponse(leaky(TimeoutError)).body).toMatchObject({
      code: 'TIMEOUT',
      message: 'Gateway timeout',
    });
    expect(m.mapToErrorResponse(leaky(BadGatewayError)).body).toMatchObject({
      code: 'BAD_GATEWAY',
      message: 'Bad gateway',
    });
    class Boom extends AppError {
      readonly category = 'infrastructure' as const;
      readonly code: string = 'BOOM';
      readonly httpStatus = 500;
    }
    expect(
      m.mapToErrorResponse(new Boom('stack of secrets')).body,
    ).toMatchObject({ code: 'BOOM', message: 'Internal server error' });
  });

  it('a subclass can opt in when its 5xx message is deliberately written for end users', () => {
    class MaintenanceWindow extends ServiceUnavailableError {
      override readonly code: string = 'MAINTENANCE_WINDOW';
      override get exposeMessage(): boolean {
        return true;
      }
    }
    expect(
      mapperFor('production').mapToErrorResponse(
        new MaintenanceWindow('Back at 02:00 UTC'),
      ).body.message,
    ).toBe('Back at 02:00 UTC');
  });

  it('development and test keep the real message (a debugging aid, like 5xx details)', () => {
    for (const env of ['development', 'test']) {
      expect(
        mapperFor(env).mapToErrorResponse(leaky(ServiceUnavailableError)).body
          .message,
      ).toContain('ECONNREFUSED');
    }
  });

  it('4xx messages are authored for the client and pass through in every environment', () => {
    for (const env of ['production', 'staging', 'test']) {
      expect(
        mapperFor(env).mapToErrorResponse(
          new ConflictError('Slug already taken'),
        ).body.message,
      ).toBe('Slug already taken');
    }
  });

  it('the REAL message is still logged — the client gets less, the operator loses nothing', () => {
    const logger = fakeLogger();
    const err = leaky(ServiceUnavailableError);
    new ErrorReporter(
      asLogger(logger),
      new ErrorsMetricsCollectorService(),
    ).report(err, mapperFor('production').mapToErrorResponse(err));
    expect(logger.error).toHaveBeenCalledWith('Request failed', err, {
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
    });
    expect((logger.error.mock.calls[0][1] as Error).message).toContain(
      'ECONNREFUSED',
    );
  });

  it('a subclass that hides a 4xx message gets a neutral fixed one', () => {
    class Quiet extends NotFoundError {
      override get exposeMessage(): boolean {
        return false;
      }
    }
    expect(
      mapperFor('production').mapToErrorResponse(
        new Quiet('user 4412 does not exist'),
      ).body.message,
    ).toBe('Request could not be processed');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('H-03 — client-bound `details` are projected and size-bounded (review F-05, F-14)', () => {
  it('toClientDetails() decides what a client sees — a careless { user } can be projected down to an allow-list', () => {
    class UserTaken extends ConflictError {
      override readonly code: string = 'USER_TAKEN';
      override toClientDetails(): unknown {
        return { field: 'email' };
      }
    }
    const err = new UserTaken('Email already registered', {
      user: { id: 7, email: 'a@b.c', passwordHash: 'x' },
      field: 'email',
    });
    const r = mapperFor('production').mapToErrorResponse(err);
    expect(r.body.details).toEqual({ field: 'email' });
    expect(err.details).toMatchObject({ user: { id: 7 } }); // the LOG side keeps everything
  });

  it('a projection that returns undefined omits `details` entirely', () => {
    class Silent extends ConflictError {
      override toClientDetails(): unknown {
        return undefined;
      }
    }
    expect(
      'details' in
        mapperFor('production').mapToErrorResponse(new Silent('x', { a: 1 }))
          .body,
    ).toBe(false);
  });

  it('free-form details are NOT sent by default — only `{ path, message }` entries are (R3 M5)', () => {
    const m = mapperFor('production');
    const leak = { user: { id: 7, email: 'a@b.c', passwordHash: 'x' } };
    expect(
      'details' in m.mapToErrorResponse(new ConflictError('exists', leak)).body,
    ).toBe(false);
    // a FieldError array is rebuilt from exactly its two string fields: anything else riding on an entry is dropped
    const noisy = [
      { path: 'email', message: 'taken', passwordHash: 'x', extra: { a: 1 } },
      'not an entry',
      { path: 1, message: 2 },
    ];
    expect(
      m.mapToErrorResponse(new ConflictError('exists', noisy)).body.details,
    ).toEqual([{ path: 'email', message: 'taken' }]);
    // …and nothing field-shaped at all means no `details` key rather than an empty array
    expect(
      'details' in
        m.mapToErrorResponse(new ConflictError('exists', ['a', 'b'])).body,
    ).toBe(false);
  });

  it('UnprocessableEntityError is the free-form carrier: its details ARE the client payload', () => {
    const r = mapperFor('production').mapToErrorResponse(
      new UnprocessableEntityError('no funds', {
        reason: 'INSUFFICIENT_BALANCE',
        required: 100,
      }),
    );
    expect(r.body.details).toEqual({
      reason: 'INSUFFICIENT_BALANCE',
      required: 100,
    });
  });

  it('an oversized free-form object is replaced by { truncated: true }, not shipped', () => {
    const r = mapperFor('production').mapToErrorResponse(
      new UnprocessableEntityError('big', { blob: 'x'.repeat(50_000) }),
    );
    expect(r.body.details).toEqual({ truncated: true });
  });

  it('the size cap counts UTF-8 BYTES, not UTF-16 units: ~3 KB of Arabic text is ~6 KB on the wire', () => {
    const arabic = 'ب'.repeat(2_000); // 2,000 code units, 4,000 bytes
    const fits = mapperFor('production').mapToErrorResponse(
      new UnprocessableEntityError('x', { text: arabic }),
    );
    expect(fits.body.details).toEqual({ text: arabic });
    const over = mapperFor('production').mapToErrorResponse(
      new UnprocessableEntityError('x', {
        text: arabic,
        more: arabic,
        third: arabic,
      }),
    );
    expect(over.body.details).toEqual({ truncated: true }); // 12,000 bytes, though only ~6,000 units
  });

  it('an oversized FieldError array keeps as many leading entries as fit and says how many were omitted', () => {
    const details = Array.from({ length: 40 }, (_, i) => ({
      path: `field${i}`,
      message: 'm'.repeat(400),
    }));
    const r = mapperFor('production').mapToErrorResponse(
      new ValidationError('v', details),
    );
    const out = r.body.details as { path: string; message: string }[];
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(
      8 * 1024,
    );
    expect(out[0].path).toBe('field0');
    const last = out[out.length - 1];
    expect(last.path).toBe('');
    expect(last.message).toMatch(/^\d+ more errors omitted$/);
    expect(out.length - 1 + Number(last.message.split(' ')[0])).toBe(40); // nothing lost without being counted
  });

  it('a details array that is not FieldError-shaped is sliced WITHOUT appending a { path, message } object to it', () => {
    const ids = Array.from({ length: 120 }, (_, i) => `id-${i}`);
    const out = mapperFor('production').mapToErrorResponse(
      new UnprocessableEntityError('dups', ids),
    ).body.details as unknown[];
    expect(out).toHaveLength(50);
    expect(out.every((x) => typeof x === 'string')).toBe(true);
  });

  it('normal field-level details are untouched', () => {
    const fields = [{ path: 'postId', message: 'no such post' }];
    expect(
      mapperFor('production').mapToErrorResponse(new NotFoundError('n', fields))
        .body.details,
    ).toEqual(fields);
  });

  it('un-serializable details do not make the mapper throw (the filter drops them at send time)', () => {
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    const r = mapperFor('production').mapToErrorResponse(
      new UnprocessableEntityError('c', circular),
    );
    expect(r.status).toBe(422);
    expect(r.mapperFailure).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('H-04 — a failing mapper is never silent (review F-06)', () => {
  const brokenConfig = {
    getEnvironment: () => {
      throw new Error('config stub has no environment');
    },
  } as unknown as ConfigService;

  it('falls back to a generic 500 AND says why (mapperFailure) — it used to be an unexplained 500', () => {
    const r = new ErrorMapperService(brokenConfig).mapToErrorResponse(
      new NotFoundError('x'),
    );
    expect(r).toMatchObject({
      status: 500,
      category: 'unknown',
      body: { code: 'INTERNAL_ERROR' },
    });
    expect((r.mapperFailure as Error).message).toBe(
      'config stub has no environment',
    );
  });

  it('a healthy mapper never sets mapperFailure', () => {
    expect(
      mapperFor('production').mapToErrorResponse(new NotFoundError('x'))
        .mapperFailure,
    ).toBeUndefined();
  });

  it('the reporter logs the mapper failure once, with the mapper error as the cause, and counts it', () => {
    const logger = fakeLogger();
    const metrics = new ErrorsMetricsCollectorService();
    const original = new NotFoundError('x');
    const mapped = new ErrorMapperService(brokenConfig).mapToErrorResponse(
      original,
    );
    new ErrorReporter(asLogger(logger), metrics).report(original, mapped);
    expect(logger.error).toHaveBeenCalledWith(
      'Error mapper failed — responded with a generic 500',
      mapped.mapperFailure,
      {
        channel: 'http',
        originalError: 'NotFoundError',
      },
    );
    expect(metrics.getMetricsSnapshot().mapperFailures).toBe(1);
  });

  it('mapper-failure log lines are themselves rate-limited, while the counter stays exact', () => {
    const logger = fakeLogger();
    const metrics = new ErrorsMetricsCollectorService();
    const reporter = new ErrorReporter(asLogger(logger), metrics);
    const mapped: MappedError = {
      status: 500,
      category: 'unknown',
      body: { code: 'INTERNAL_ERROR', message: 'm' },
      mapperFailure: new Error('cfg'),
    };
    for (let i = 0; i < 200; i++) reporter.report(new Error('e'), mapped);
    const mapperLines = logger.error.mock.calls.filter(
      (c) => c[0] === 'Error mapper failed — responded with a generic 500',
    );
    expect(mapperLines.length).toBe(5);
    expect(metrics.getMetricsSnapshot().mapperFailures).toBe(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('H-05 — LogThrottle (review F-03)', () => {
  it('allows `limit` lines per key per window, withholds the rest, and reports the count on the next window', () => {
    const c = clock();
    const t = new LogThrottle(10_000, 256, c.now);
    const results = Array.from({ length: 8 }, () => t.check('k', 3).allowed);
    expect(results).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
    c.advance(10_000);
    expect(t.check('k', 3)).toEqual({ allowed: true, suppressedBefore: 5 });
    expect(t.check('k', 3)).toEqual({ allowed: true, suppressedBefore: 0 }); // the count is reported once
  });

  it('keys are independent', () => {
    const t = new LogThrottle(10_000, 256, clock().now);
    expect(t.check('a', 1).allowed).toBe(true);
    expect(t.check('a', 1).allowed).toBe(false);
    expect(t.check('b', 1).allowed).toBe(true);
  });

  it('is bounded: past maxKeys new keys share ONE overflow bucket — nothing is evicted, memory never grows', () => {
    const t = new LogThrottle(10_000, 3, clock().now);
    for (const k of ['a', 'b', 'c']) t.check(k, 1); // the table is now full
    expect(t.check('d', 1).allowed).toBe(true); // first line of the overflow bucket
    expect(t.check('e', 1).allowed).toBe(false); // a DIFFERENT unseen key, same bucket, same budget
    expect(t.check('a', 1).allowed).toBe(false); // 'a' kept its counter: a burst of new keys did not reset it
    expect(t.size).toBe(4); // 3 keys + the overflow bucket, however many distinct keys arrive
    for (let i = 0; i < 1_000; i++) t.check(`k${i}`, 1);
    expect(t.size).toBe(4);
  });

  it('sweep() drops expired entries (the table recovers after a storm) and reports the counts nobody else will', () => {
    const c = clock();
    const t = new LogThrottle(10_000, 3, c.now);
    for (let i = 0; i < 5; i++) t.check('noisy', 2); // 2 allowed, 3 withheld
    t.check('quiet', 2);
    expect(t.sweep()).toEqual([]); // nothing has expired yet
    c.advance(10_000);
    expect(t.sweep()).toEqual([{ key: 'noisy', suppressed: 3 }]); // 'quiet' withheld nothing, so it is just dropped
    expect(t.size).toBe(0);
    expect(t.check('noisy', 2)).toEqual({ allowed: true, suppressedBefore: 0 }); // reported once — not again on the next line
  });

  it('sweep() does real work at most once per window', () => {
    const c = clock();
    const t = new LogThrottle(10_000, 8, c.now);
    t.check('k', 1);
    t.check('k', 1);
    c.advance(10_000);
    expect(t.sweep()).toHaveLength(1);
    t.check('k2', 1);
    t.check('k2', 1);
    c.advance(9_999);
    expect(t.sweep()).toEqual([]); // inside the same window as the previous sweep
  });
});

describe('H-06 — an outage cannot become a log flood, and the counters stay exact (review F-03)', () => {
  const outage = (n: number) => {
    const logger = fakeLogger();
    const metrics = new ErrorsMetricsCollectorService();
    const c = clock();
    const reporter = new ErrorReporter(asLogger(logger), metrics, {
      throttle: new LogThrottle(10_000, 256, c.now),
    });
    const err = new ServiceUnavailableError('Redis is unavailable');
    const mapped = mapperFor('production').mapToErrorResponse(err);
    for (let i = 0; i < n; i++) reporter.report(err, mapped);
    return { logger, metrics, reporter, c, err, mapped };
  };

  it('5,000 identical 503s → at most 50 ERROR lines in the window; all 5,000 still counted', () => {
    const { logger, metrics } = outage(5_000);
    expect(logger.error).toHaveBeenCalledTimes(50);
    const snap = metrics.getMetricsSnapshot();
    expect(snap.errorsTotal).toBe(5_000);
    expect(snap.errorsByCode.SERVICE_UNAVAILABLE).toBe(5_000);
    expect(snap.logsSuppressed).toBe(4_950);
  });

  it('the next window opens with a line that says how many were withheld — nothing is hidden silently', () => {
    const { logger, reporter, c, err, mapped } = outage(1_000);
    logger.error.mockClear();
    c.advance(10_000);
    reporter.report(err, mapped);
    expect(logger.error).toHaveBeenCalledWith('Request failed', err, {
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
      suppressedSincePrevious: 950,
    });
  });

  it('DIFFERENT failures are not starved by a noisy one: another code / error class has its own budget', () => {
    const { logger, reporter } = outage(1_000);
    logger.error.mockClear();
    const other = new TimeoutError('Redis command timed out');
    reporter.report(other, mapperFor('production').mapToErrorResponse(other));
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('client errors are limited too (a scanner probing random URLs): 20 INFO lines, not thousands', () => {
    const logger = fakeLogger();
    const metrics = new ErrorsMetricsCollectorService();
    const reporter = new ErrorReporter(asLogger(logger), metrics, {
      throttle: new LogThrottle(10_000, 256, clock().now),
    });
    const err = new NotFoundError('nope');
    const mapped = mapperFor('production').mapToErrorResponse(err);
    for (let i = 0; i < 3_000; i++) reporter.report(err, mapped);
    expect(logger.info).toHaveBeenCalledTimes(20);
    expect(metrics.getMetricsSnapshot().errorsTotal).toBe(3_000);
  });

  it('401/403/429 keep their own WARN budget', () => {
    const logger = fakeLogger();
    const reporter = new ErrorReporter(
      asLogger(logger),
      new ErrorsMetricsCollectorService(),
      { throttle: new LogThrottle(10_000, 256, clock().now) },
    );
    const mapped: MappedError = {
      status: 429,
      category: 'infrastructure',
      body: { code: 'RATE_LIMITED', message: 'slow down' },
    };
    for (let i = 0; i < 100; i++) reporter.report(new Error('x'), mapped);
    expect(logger.warn).toHaveBeenCalledTimes(20);
  });

  it('never throws, whatever the logger or the metrics do', () => {
    const exploding = {
      error: () => {
        throw new Error('sink down');
      },
      warn: () => {
        throw new Error('sink down');
      },
      info: () => {
        throw new Error('sink down');
      },
    } as unknown as ILogger;
    const metrics = {
      record: () => {
        throw new Error('boom');
      },
      recordLogSuppressed: () => {
        throw new Error('boom');
      },
      getMetricsSnapshot: vi.fn(),
    };
    const reporter = new ErrorReporter(exploding, metrics);
    const err = new ServiceUnavailableError('x');
    const mapped = mapperFor('production').mapToErrorResponse(err);
    expect(() => {
      for (let i = 0; i < 100; i++) reporter.report(err, mapped);
    }).not.toThrow();
  });

  it('fakes written against the ORIGINAL metrics port (record + getMetricsSnapshot only) keep working', () => {
    const logger = fakeLogger();
    const legacy = { record: vi.fn(), getMetricsSnapshot: vi.fn() };
    const reporter = new ErrorReporter(asLogger(logger), legacy, {
      throttle: new LogThrottle(10_000, 256, clock().now),
    });
    const err = new ServiceUnavailableError('x');
    const mapped = mapperFor('production').mapToErrorResponse(err);
    expect(() => {
      for (let i = 0; i < 100; i++) reporter.report(err, mapped);
    }).not.toThrow();
    expect(legacy.record).toHaveBeenCalledTimes(100);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('H-07 — both filters report through the one ErrorReporter (review F-15)', () => {
  const fakeHttpHost = (res: unknown): ArgumentsHost =>
    ({
      getType: () => 'http',
      switchToHttp: () => ({ getResponse: () => res }),
    }) as unknown as ArgumentsHost;
  const fakeWsHost = (client: unknown): ArgumentsHost =>
    ({
      getType: () => 'ws',
      switchToWs: () => ({ getClient: () => client }),
    }) as unknown as ArgumentsHost;

  it('GlobalExceptionFilter: a burst is rate-limited in the log, exact in the metrics, and every request still gets its response', () => {
    const logger = fakeLogger();
    const metrics = new ErrorsMetricsCollectorService();
    const filter = new GlobalExceptionFilter(
      mapperFor('production'),
      asLogger(logger),
      metrics,
    );
    const json = vi.fn();
    const res = { status: vi.fn(() => ({ json })), setHeader: vi.fn() };
    for (let i = 0; i < 500; i++)
      filter.catch(new ServiceUnavailableError('db down'), fakeHttpHost(res));
    expect(res.status).toHaveBeenCalledTimes(500);
    expect(json).toHaveBeenCalledTimes(500);
    expect(json).toHaveBeenLastCalledWith({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Service unavailable',
    }); // F-04 on the wire
    expect(logger.error).toHaveBeenCalledTimes(50);
    expect(metrics.getMetricsSnapshot().errorsTotal).toBe(500);
  });

  it('WsExceptionFilter: same policy, WS-prefixed, and the client still receives the error event', () => {
    const logger = fakeLogger();
    const metrics = new ErrorsMetricsCollectorService();
    const filter = new WsExceptionFilter(
      mapperFor('production'),
      asLogger(logger),
      metrics,
    );
    const emit = vi.fn();
    for (let i = 0; i < 300; i++)
      filter.catch(new TimeoutError('slow'), fakeWsHost({ emit }));
    expect(emit).toHaveBeenCalledTimes(300);
    expect(logger.error).toHaveBeenCalledTimes(50);
    expect(logger.error.mock.calls[0][0]).toBe('WS Request failed');
    expect(metrics.getMetricsSnapshot().errorsTotal).toBe(300);
  });

  it('the HTTP and WS filters keep SEPARATE budgets (each is its own reporter)', () => {
    const logger = fakeLogger();
    const metrics = new ErrorsMetricsCollectorService();
    const http = new GlobalExceptionFilter(
      mapperFor('production'),
      asLogger(logger),
      metrics,
    );
    const ws = new WsExceptionFilter(
      mapperFor('production'),
      asLogger(logger),
      metrics,
    );
    const res = { status: () => ({ json: vi.fn() }), setHeader: vi.fn() };
    for (let i = 0; i < 100; i++)
      http.catch(new TimeoutError('x'), fakeHttpHost(res));
    for (let i = 0; i < 100; i++)
      ws.catch(new TimeoutError('x'), fakeWsHost({ emit: vi.fn() }));
    expect(logger.error).toHaveBeenCalledTimes(100); // 50 + 50
  });

  it('a failing mapper still produces a response and is reported (end to end through the filter)', () => {
    const logger = fakeLogger();
    const metrics = new ErrorsMetricsCollectorService();
    const broken = new ErrorMapperService({
      getEnvironment: () => {
        throw new Error('cfg');
      },
    } as unknown as ConfigService);
    const filter = new GlobalExceptionFilter(broken, asLogger(logger), metrics);
    const json = vi.fn();
    filter.catch(
      new NotFoundError('x'),
      fakeHttpHost({ status: () => ({ json }), setHeader: vi.fn() }),
    );
    expect(json).toHaveBeenCalledWith({
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    });
    expect(metrics.getMetricsSnapshot().mapperFailures).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('H-08 — metrics: a code cap sized for a real application, and overflow is visible (review F-07)', () => {
  it('the cap is high enough for a multi-domain platform', () => {
    expect(MAX_DISTINCT_CODES).toBeGreaterThanOrEqual(500);
  });

  it('codes beyond the cap fold into _OTHER AND are counted in codesOverflowed — never silently', () => {
    const m = new ErrorsMetricsCollectorService();
    for (let i = 0; i < MAX_DISTINCT_CODES + 25; i++)
      m.record('domain', 404, `C_${i}`);
    const snap = m.getMetricsSnapshot();
    expect(snap.errorsByCode[OVERFLOW_CODE]).toBe(25);
    expect(snap.codesOverflowed).toBe(25);
    m.record('domain', 404, 'C_0'); // a tracked code keeps its own line and does not count as overflow
    expect(m.getMetricsSnapshot().codesOverflowed).toBe(25);
  });

  it('recordLogSuppressed / recordMapperFailure accumulate into the snapshot', () => {
    const m = new ErrorsMetricsCollectorService();
    m.recordLogSuppressed();
    m.recordLogSuppressed(4);
    m.recordMapperFailure();
    expect(m.getMetricsSnapshot()).toMatchObject({
      logsSuppressed: 5,
      mapperFailures: 1,
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('H-09 — the missing status classes (review F-10)', () => {
  it.each([
    [new GoneError('gone'), 410, 'GONE', 'domain', false],
    [
      new PreconditionFailedError('stale'),
      412,
      'PRECONDITION_FAILED',
      'domain',
      false,
    ],
    [
      new UnprocessableEntityError('rule'),
      422,
      'UNPROCESSABLE_ENTITY',
      'validation',
      false,
    ],
    [
      new BadGatewayError('upstream'),
      502,
      'BAD_GATEWAY',
      'infrastructure',
      true,
    ],
  ] as const)(
    '%s is mapped like a built-in',
    (err, status, code, category, retryable) => {
      expect(err).toBeInstanceOf(AppError);
      expect(err.retryable).toBe(retryable);
      const r = mapperFor('production').mapToErrorResponse(err);
      expect(r.status).toBe(status);
      expect(r.category).toBe(category);
      expect(r.body.code).toBe(code);
    },
  );

  it('class and HttpException fallback agree on code AND category for the same status, so the two paths report identically', () => {
    for (const [status, err] of [
      [410, new GoneError('x')],
      [412, new PreconditionFailedError('x')],
      [422, new UnprocessableEntityError('x')],
      [502, new BadGatewayError('x')],
    ] as const) {
      const fallback = mapHttpExceptionStatus(status);
      expect({ code: err.code, category: err.category }).toEqual({
        code: fallback.code,
        category: fallback.category,
      });
    }
  });

  it('412 now has its own fallback row (it used to be CLIENT_ERROR)', () => {
    expect(mapHttpExceptionStatus(412)).toMatchObject({
      code: 'PRECONDITION_FAILED',
      category: 'domain',
    });
  });

  it('UnprocessableEntityError carries free-form details to the client, like any 4xx', () => {
    expect(
      mapperFor('production').mapToErrorResponse(
        new UnprocessableEntityError('Insufficient funds', {
          balance: 10,
          required: 25,
        }),
      ).body.details,
    ).toEqual({ balance: 10, required: 25 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('H-10 — Zod issue flattening does bounded work (review F-12)', () => {
  it('5,000 issues: only the first 50 are ever read; the marker still reports the true remainder', () => {
    let reads = 0;
    const issues = Array.from({ length: 5_000 }, (_, i) => ({
      get path() {
        reads += 1;
        return ['items', i];
      },
      message: 'bad',
    }));
    const err = Object.assign(new Error('x'), {
      name: 'ZodError',
      issues,
      requestValidation: true,
    });
    const r = mapperFor('production').mapToErrorResponse(err);
    const d = r.body.details as { path: string; message: string }[];
    expect(d).toHaveLength(51);
    expect(d[50]).toEqual({ path: '', message: '4950 more errors omitted' });
    expect(reads).toBe(50);
  });

  it('50 or fewer issues carry no marker', () => {
    const err = Object.assign(new Error('x'), {
      name: 'ZodError',
      issues: [{ path: ['a'], message: 'bad' }],
      requestValidation: true,
    });
    expect(
      mapperFor('production').mapToErrorResponse(err).body.details,
    ).toEqual([{ path: 'a', message: 'bad' }]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('H-11 — VALIDATION_ERROR: `details` is optional for every code (review F-16)', () => {
  // Contract, not accident: `details` appears only when the source had field-level information. These three sources
  // all produce `code: VALIDATION_ERROR`; only two of them can say WHICH fields failed.
  it('a ValidationError carries its field details', () => {
    const r = mapperFor('production').mapToErrorResponse(
      new ValidationError('Validation failed', [
        { path: 'title', message: 'too short' },
      ]),
    );
    expect(r.body).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: [{ path: 'title', message: 'too short' }],
    });
  });

  it('a request-origin ZodError carries its field details', () => {
    const e = Object.assign(new Error('x'), {
      name: 'ZodError',
      issues: [{ path: ['title'], message: 'too short' }],
      requestValidation: true,
    });
    const r = mapperFor('production').mapToErrorResponse(e);
    expect(r.body).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: [{ path: 'title', message: 'too short' }],
    });
  });

  it("Nest's BadRequestException maps to the same code WITHOUT a `details` key at all — clients must branch on `code`, not on `details`", () => {
    const r = mapperFor('production').mapToErrorResponse(
      new BadRequestException('Malformed request'),
    );
    expect(r.body.code).toBe('VALIDATION_ERROR');
    expect('details' in r.body).toBe(false);
  });

  it('an array message from an HttpException is joined into `message`, never promoted to `details`', () => {
    const r = mapperFor('production').mapToErrorResponse(
      new BadRequestException(['a must be a string', 'b is required']),
    );
    expect(r.body.message).toBe('a must be a string; b is required');
    expect('details' in r.body).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('H-12 — an AppError with an impossible httpStatus is answered as Unknown, not as a half-trusted 500 (review F-13)', () => {
  const careless = (status: unknown): NotFoundError => {
    const e = new NotFoundError('post p-1 missing');
    Object.defineProperty(e, 'httpStatus', { value: status }); // what a subclass effectively does when the literal type is bypassed
    return e;
  };

  it.each([
    [200],
    [302],
    [399],
    [600],
    [Number.NaN],
    ['404'],
    [undefined],
    [404.5],
  ])(
    'httpStatus %p → 500 INTERNAL_ERROR, category unknown — the subclass code/category do not ride along',
    (status) => {
      const r = mapperFor('production').mapToErrorResponse(careless(status));
      expect(r.status).toBe(500);
      expect(r.category).toBe('unknown');
      expect(r.body).toEqual({
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      });
    },
  );

  it('it is REPORTED, not silent: mapperFailure names the subclass, its code and the bad value', () => {
    class PostNotFound extends NotFoundError {
      override readonly code: string = 'POST_NOT_FOUND';
    }
    const e = new PostNotFound('x');
    Object.defineProperty(e, 'httpStatus', { value: 200 });
    const r = mapperFor('production').mapToErrorResponse(e);
    expect((r.mapperFailure as Error).message).toBe(
      'AppError subclass PostNotFound (code POST_NOT_FOUND) declares an invalid httpStatus: 200',
    );
  });

  it('…and the reporter logs it (rate-limited) with the ORIGINAL exception still in the log, and counts it as a defect', () => {
    const logger = fakeLogger();
    const metrics = new ErrorsMetricsCollectorService();
    const e = careless(200);
    new ErrorReporter(asLogger(logger), metrics).report(
      e,
      mapperFor('production').mapToErrorResponse(e),
    );
    const snap = metrics.getMetricsSnapshot();
    expect(snap.mapperFailures).toBe(1);
    expect(snap.errorsByCategory.unknown).toBe(1);
    expect(snap.errorsByCategory.domain).toBe(0); // it used to be counted as a domain error
    expect(logger.error).toHaveBeenCalledWith('Unhandled exception', e, {
      code: 'INTERNAL_ERROR',
      status: 500,
    });
  });

  it('every VALID status is untouched (the check is exact, not a blanket fallback)', () => {
    for (const status of [400, 404, 409, 422, 429, 500, 503, 599]) {
      const e = careless(status);
      expect(mapperFor('production').mapToErrorResponse(e).status).toBe(status);
      expect(
        mapperFor('production').mapToErrorResponse(e).mapperFailure,
      ).toBeUndefined();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('H-13 — a server-side failure marks the active trace span as failed (review F-17)', () => {
  const run = (err: unknown, spy = vi.fn()) => {
    const reporter = new ErrorReporter(
      asLogger(fakeLogger()),
      new ErrorsMetricsCollectorService(),
      { recordSpanError: spy },
    );
    reporter.report(err, mapperFor('production').mapToErrorResponse(err));
    return spy;
  };

  it('a 5xx AppError records the exception on the span', () => {
    const err = new ServiceUnavailableError('redis down');
    expect(run(err)).toHaveBeenCalledWith(err);
  });

  it('an Unknown error (a real bug) records it too', () => {
    const err = new TypeError('x is not a function');
    expect(run(err)).toHaveBeenCalledWith(err);
  });

  it('a mapper failure (generic 500) records it', () => {
    const e = new NotFoundError('x');
    Object.defineProperty(e, 'httpStatus', { value: 200 });
    expect(run(e)).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new NotFoundError('nope')],
    [new ValidationError('v', [{ path: 'a', message: 'b' }])],
    [new RateLimitedError('slow down')],
  ])(
    'a client error (%p) does NOT mark the span — a scanner probing random URLs must not paint the trace backend red',
    (err) => {
      expect(run(err)).not.toHaveBeenCalled();
    },
  );

  it('it is not rate-limited: every failed span is marked even while the LOG line is being withheld', () => {
    const spy = vi.fn();
    const logger = fakeLogger();
    const reporter = new ErrorReporter(
      asLogger(logger),
      new ErrorsMetricsCollectorService(),
      {
        recordSpanError: spy,
        throttle: new LogThrottle(10_000, 256, clock().now),
      },
    );
    const err = new ServiceUnavailableError('down');
    const mapped = mapperFor('production').mapToErrorResponse(err);
    for (let i = 0; i < 500; i++) reporter.report(err, mapped);
    expect(logger.error).toHaveBeenCalledTimes(50);
    expect(spy).toHaveBeenCalledTimes(500);
  });

  it('a throwing tracer can never break error reporting', () => {
    const boom = vi.fn(() => {
      throw new Error('otel exploded');
    });
    const err = new ServiceUnavailableError('down');
    expect(() => run(err, boom)).not.toThrow();
    expect(boom).toHaveBeenCalledTimes(1);
  });

  it("the default is Tracing's real recordSpanError, which is a harmless no-op with no active span", () => {
    const reporter = new ErrorReporter(
      asLogger(fakeLogger()),
      new ErrorsMetricsCollectorService(),
    );
    const err = new ServiceUnavailableError('down');
    expect(() =>
      reporter.report(err, mapperFor('production').mapToErrorResponse(err)),
    ).not.toThrow();
  });
});
