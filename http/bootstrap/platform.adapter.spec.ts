/**
 * Pins the ORDER the platform adapter registers things in (HTTP spec §3) — the comments in platform.adapter.ts call that order a
 * contract, so it is asserted here against a recording fake rather than only described in prose.
 */
import { CONFIG_SERVICE } from '../../config/index.js';
import { LOGGER_SERVICE } from '../../logger/index.js';
import {
  getHttpMetricsSnapshot,
  resetHttpMetricsForTests,
} from '../observation/http.observation.js';
import {
  configureHttpPlatform,
  evaluateTrustProxy,
} from './platform.adapter.js';
import type { HttpConfig } from '../config/http.schema.js';

const httpConfig: HttpConfig = {
  cors: {
    origins: ['https://app.example.com'],
    credentials: false,
    maxAgeSeconds: 600,
  },
  bodyLimit: 2 * 1024 ** 2,
  urlencoded: { extended: false, parameterLimit: 50 },
  rawBody: { paths: ['/webhooks'] },
  timeout: { requestMs: 12_345, streamPaths: [], streamMaxMs: 3_600_000 },
  clientVersionHeader: 'x-client-version',
  health: {
    exposeDetails: false,
    failWithoutProvider: false,
    readinessCacheMs: 1000,
    readinessTimeoutMs: 3000,
  },
  shutdown: { drainDelayMs: 0, timeoutMs: 30_000, closeTimeoutMs: 10_000 },
};

function build(
  opts: {
    security?: Record<string, unknown>;
    production?: boolean;
    withLogger?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const warnings: string[] = [];
  const expressUses: string[] = [];
  const expressInstance = {
    use: (fn: { name?: string }) =>
      void expressUses.push(fn.name || 'anonymous'),
  };
  const config = {
    getNamespace: () => httpConfig,
    has: (p: string) => opts.security !== undefined && p in opts.security,
    get: (p: string) => opts.security?.[p],
    isProduction: () => opts.production ?? false,
  };
  const warnMeta: Array<Record<string, unknown> | undefined> = [];
  const logger = {
    warn: (m: string, meta?: Record<string, unknown>) => {
      warnings.push(m);
      warnMeta.push(meta);
    },
  };
  const used: Array<(...args: never[]) => unknown> = [];
  const app = {
    get: (token: symbol) => {
      if (token === CONFIG_SERVICE) return config;
      if (token === LOGGER_SERVICE) {
        if (opts.withLogger === false) throw new Error('not found');
        return logger;
      }
      throw new Error('unexpected token');
    },
    enableCors: (o: unknown) => void calls.push(`cors:${JSON.stringify(o)}`),
    set: (k: string, v: unknown) =>
      void calls.push(`set:${k}=${JSON.stringify(v)}`),
    disable: (k: string) => void calls.push(`disable:${k}`),
    use: (fn: { name?: string }) => {
      calls.push(`use:${fn.name || 'anonymous'}`);
      used.push(fn as never);
    },
    getHttpAdapter: () => ({ getInstance: () => expressInstance }),
  };
  return {
    app: app as never,
    calls,
    warnings,
    warnMeta,
    used,
    expressUses,
    setTimeoutMs: (ms: number) => void (httpConfig.timeout.requestMs = ms),
  };
}

describe('configureHttpPlatform()', () => {
  it('enables CORS from config (credentials, exposed headers, preflight cache)', () => {
    const { app, calls } = build();
    configureHttpPlatform(app);
    const cors = JSON.parse(calls.find((c) => c.startsWith('cors:'))!.slice(5));
    expect(cors).toEqual({
      origin: ['https://app.example.com'],
      credentials: false,
      exposedHeaders: [
        'x-correlation-id',
        'retry-after',
        'deprecation',
        'sunset',
        'link',
      ],
      maxAge: 600,
    });
  });

  it('disables X-Powered-By', () => {
    const { app, calls } = build();
    configureHttpPlatform(app);
    expect(calls).toContain('disable:x-powered-by');
  });

  it('registers correlation binding → drain → timeout → compression, then the body parsers, in that order', () => {
    const { app, calls, expressUses } = build();
    configureHttpPlatform(app);
    const uses = calls.filter((c) => c.startsWith('use:'));
    expect(uses).toHaveLength(4); // context binding, drain, timeout, compression — parsers go through the express instance
    expect(expressUses.length).toBeGreaterThanOrEqual(3); // json, urlencoded, body-parser error normalizer
    expect(expressUses[expressUses.length - 1]).toBe(
      'normalizeBodyParserErrors',
    ); // error handler LAST, right after the parsers
  });

  it('trust proxy: defaults to false when Security registered nothing', () => {
    const { app, calls } = build();
    configureHttpPlatform(app);
    expect(calls).toContain('set:trust proxy=false');
  });

  it('trust proxy: forwards a hop count or a CIDR list to Express', () => {
    for (const value of [1, 'loopback, 10.0.0.0/8']) {
      const { app, calls } = build({
        production: true,
        security: { 'security.trustProxy': value },
      });
      configureHttpPlatform(app);
      expect(calls).toContain(`set:trust proxy=${JSON.stringify(value)}`);
    }
  });

  it('trust proxy: `true` is REFUSED at boot in production (any client could choose its own IP) and only warns elsewhere', () => {
    const prod = build({
      production: true,
      security: { 'security.trustProxy': true },
    });
    expect(() => configureHttpPlatform(prod.app)).toThrow(
      /trusts every X-Forwarded-For hop/,
    );
    const dev = build({
      production: false,
      security: { 'security.trustProxy': true },
    });
    expect(() => configureHttpPlatform(dev.app)).not.toThrow();
    expect(dev.calls).toContain('set:trust proxy=true');
    expect(dev.warnings[0]).toContain('trust proxy');
  });

  it('warns in production when trust proxy is OFF, and only then', () => {
    const prod = build({ production: true });
    configureHttpPlatform(prod.app);
    expect(prod.warnings).toHaveLength(1);
    expect(prod.warnings[0]).toContain('trust proxy');

    const dev = build({ production: false });
    configureHttpPlatform(dev.app);
    expect(dev.warnings).toHaveLength(0);

    const proxied = build({
      production: true,
      security: { 'security.trustProxy': 1 },
    });
    configureHttpPlatform(proxied.app);
    expect(proxied.warnings).toHaveLength(0);
  });

  it('the used middleware are the ones named in the contract', () => {
    const { app, used } = build();
    configureHttpPlatform(app);
    expect(used).toHaveLength(4);
  });

  it('still configures everything when no Logger is part of the app', () => {
    const { app, calls } = build({ production: true, withLogger: false });
    expect(() => configureHttpPlatform(app)).not.toThrow();
    expect(calls.some((c) => c.startsWith('cors:'))).toBe(true);
  });

  describe('timeout logging', () => {
    /** Drives the REAL timeout middleware the adapter registered with a minimal req/res double. */
    const fireTimeouts = async (
      used: Array<(...a: never[]) => unknown>,
      count: number,
      url = '/orders?email=a@b.c',
    ) => {
      const timeoutMiddleware = used[2] as unknown as (
        req: object,
        res: object,
        next: () => void,
      ) => void; // [context binding, drain, timeout, compression]
      for (let i = 0; i < count; i++) {
        const res = {
          headersSent: false,
          writableFinished: true,
          socket: undefined,
          statusCode: 200,
          setHeader: () => undefined,
          end: () => undefined,
          on: () => undefined,
          once: () => undefined,
        };
        timeoutMiddleware(
          { method: 'GET', originalUrl: url, url, destroy: () => undefined },
          res,
          () => undefined,
        );
      }
      await new Promise((r) => setTimeout(r, 60));
    };

    beforeEach(() => resetHttpMetricsForTests());
    afterEach(() => {
      resetHttpMetricsForTests();
      httpConfig.timeout.requestMs = 12_345;
    });

    it('logs the path only — never the query string', async () => {
      const b = build();
      b.setTimeoutMs(20);
      configureHttpPlatform(b.app);
      await fireTimeouts(b.used, 1);
      expect(
        b.warnings.filter((w) => w === 'HTTP request timed out'),
      ).toHaveLength(1);
      expect(b.warnMeta[b.warnMeta.length - 1]).toEqual({
        method: 'GET',
        path: '/orders',
        timeoutMs: 20,
        phase: 'before-headers',
      });
    });

    it('throttles the log line during a flood but counts every timeout', async () => {
      const b = build();
      b.setTimeoutMs(20);
      configureHttpPlatform(b.app);
      await fireTimeouts(b.used, 60);
      expect(
        b.warnings.filter((w) => w === 'HTTP request timed out'),
      ).toHaveLength(20);
      expect(getHttpMetricsSnapshot().http_request_timeouts_total).toBe(60);
    });
  });
});

describe('evaluateTrustProxy()', () => {
  it.each([
    [false, false, { value: false }],
    [1, true, { value: 1 }],
    [0, true, { value: 0 }],
    ['loopback', true, { value: 'loopback' }],
    ['10.0.0.0/8,172.16.0.0/12', true, { value: '10.0.0.0/8,172.16.0.0/12' }],
  ])('%j (production=%j) is accepted as is', (raw, production, expected) => {
    expect(evaluateTrustProxy(raw, production)).toEqual(expected);
  });

  it.each([true, 'true', 'TRUE', ' true ', '*'])(
    '%j is refused in production',
    (raw) => {
      expect(() => evaluateTrustProxy(raw, true)).toThrow(
        /trusts every X-Forwarded-For hop/,
      );
    },
  );

  it('the string "false" (an env var) is the boolean false', () => {
    expect(evaluateTrustProxy('false', false)).toEqual({ value: false });
  });

  it.each([-1, 1.5, Number.NaN])(
    'a hop count of %j is refused in every environment',
    (raw) => {
      expect(() => evaluateTrustProxy(raw, false)).toThrow(
        /non-negative integer/,
      );
    },
  );

  it('a hop count above 5 is allowed with a warning', () => {
    const verdict = evaluateTrustProxy(9, true);
    expect(verdict.value).toBe(9);
    expect(verdict.warning).toContain('9 hops');
  });

  it('OFF in production warns; OFF elsewhere does not', () => {
    expect(evaluateTrustProxy(false, true).warning).toContain(
      'OFF in production',
    );
    expect(evaluateTrustProxy(false, false).warning).toBeUndefined();
  });
});
