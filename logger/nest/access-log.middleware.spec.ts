import { EventEmitter } from 'node:events';
import { vi } from 'vitest';
import type { ILogger, LoggerModuleOptions } from '../logger.port.js';
import { runWithLogContext } from '../context/log-context.store.js';
import {
  ACCESS_LOG_MODULE,
  AccessLogMiddleware,
  isIgnoredPath,
  routeTemplate,
  type AccessRequest,
  type AccessResponse,
} from './access-log.middleware.js';

function setup(options: LoggerModuleOptions = {}) {
  const lines = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const child = vi.fn();
  const logger = { child, ...lines } as unknown as ILogger;
  child.mockReturnValue(logger);
  const mw = new AccessLogMiddleware(logger, options);
  return { mw, lines, child };
}

class FakeRes extends EventEmitter {
  writableFinished = false;
  constructor(
    public statusCode = 200,
    private headers: Record<string, string> = {},
  ) {
    super();
  }
  getHeader(name: string) {
    return this.headers[name];
  }
  finish() {
    this.writableFinished = true;
    this.emit('finish');
    this.emit('close');
  }
}

const run = (
  mw: AccessLogMiddleware,
  req: AccessRequest,
  res: FakeRes,
  after: () => void = () => res.finish(),
) => {
  const next = vi.fn(after);
  mw.use(req, res as unknown as AccessResponse, next);
  return next;
};

const req = (over: Partial<AccessRequest> = {}): AccessRequest => ({
  method: 'GET',
  originalUrl: '/patients/42?token=abc',
  baseUrl: '',
  route: { path: '/patients/:id' },
  headers: { 'user-agent': 'vitest' },
  ip: '10.0.0.1',
  ...over,
});

describe('AccessLogMiddleware', () => {
  it('logs ONE line per request with the route TEMPLATE — never the raw URL or query string', () => {
    const { mw, lines } = setup();
    run(mw, req(), new FakeRes(200, { 'content-length': '12' }));
    expect(lines.info).toHaveBeenCalledTimes(1);
    const [message, meta] = lines.info.mock.calls[0];
    expect(message).toBe('HTTP request completed');
    expect(meta).toMatchObject({
      method: 'GET',
      route: '/patients/:id',
      statusCode: 200,
      responseBytes: 12,
      userAgent: 'vitest',
    });
    expect(JSON.stringify(meta)).not.toContain('token=abc');
    expect(JSON.stringify(meta)).not.toContain('/patients/42');
    expect(typeof meta.durationMs).toBe('number');
  });

  it('uses a child logger tagged with the access-log module (Sentry filters on it)', () => {
    const { child } = setup();
    expect(child).toHaveBeenCalledWith({ module: ACCESS_LOG_MODULE });
  });

  it('severity follows the status: 2xx info, 4xx warn (never error), 5xx error', () => {
    const { mw, lines } = setup();
    run(mw, req(), new FakeRes(204));
    run(mw, req(), new FakeRes(404));
    run(mw, req(), new FakeRes(401));
    run(mw, req(), new FakeRes(503));
    expect(lines.info).toHaveBeenCalledTimes(1);
    expect(lines.warn).toHaveBeenCalledTimes(2);
    expect(lines.error).toHaveBeenCalledTimes(1);
    expect(lines.error.mock.calls[0][1]).toBeUndefined(); // no synthetic error object
  });

  it('an unmatched route logs a truncated path (and route: "unmatched"), not a template', () => {
    const { mw, lines } = setup();
    run(
      mw,
      req({
        route: undefined,
        originalUrl: `/wp-admin/${'x'.repeat(500)}?a=1`,
      }),
      new FakeRes(404),
    );
    const meta = lines.warn.mock.calls[0][1];
    expect(meta.route).toBe('unmatched');
    expect((meta.path as string).length).toBe(200);
    expect(meta.path as string).not.toContain('?');
  });

  it('a request answered by an earlier layer (guard 401) is still logged — it needs only the response', () => {
    const { mw, lines } = setup();
    run(
      mw,
      req({ route: undefined, originalUrl: '/secure' }),
      new FakeRes(401),
    );
    expect(lines.warn).toHaveBeenCalledTimes(1);
    expect(lines.warn.mock.calls[0][0]).toBe('HTTP request rejected');
    expect(lines.warn.mock.calls[0][1]).toMatchObject({
      statusCode: 401,
      route: 'unmatched',
      path: '/secure',
    });
  });

  it('logs once even though both `finish` and `close` fire', () => {
    const { mw, lines } = setup();
    run(mw, req(), new FakeRes(200));
    expect(lines.info).toHaveBeenCalledTimes(1);
  });

  it('a client abort (close without finish) is one warning without a status code', () => {
    const { mw, lines } = setup();
    const res = new FakeRes(200);
    run(mw, req(), res, () => {
      res.emit('close');
    });
    expect(lines.warn).toHaveBeenCalledTimes(1);
    const [message, meta] = lines.warn.mock.calls[0];
    expect(message).toBe('HTTP request aborted by client');
    expect(meta).not.toHaveProperty('statusCode');
  });

  it('ignores /health and /metrics by default, on segment boundaries only', () => {
    const { mw, lines } = setup();
    run(mw, req({ originalUrl: '/health' }), new FakeRes());
    run(mw, req({ originalUrl: '/health/live?x=1' }), new FakeRes());
    run(mw, req({ originalUrl: '/metrics' }), new FakeRes());
    expect(lines.info).not.toHaveBeenCalled();
    run(
      mw,
      req({
        originalUrl: '/healthy-patients',
        route: { path: '/healthy-patients' },
      }),
      new FakeRes(),
    );
    expect(lines.info).toHaveBeenCalledTimes(1);
  });

  it('is configurable: custom ignore list, and `enabled: false` turns it off (next() still runs)', () => {
    const custom = setup({ accessLog: { ignorePaths: ['/internal'] } });
    run(custom.mw, req({ originalUrl: '/internal/x' }), new FakeRes());
    run(custom.mw, req({ originalUrl: '/health' }), new FakeRes());
    expect(custom.lines.info).toHaveBeenCalledTimes(1);

    const off = setup({ accessLog: { enabled: false } });
    const next = run(off.mw, req(), new FakeRes());
    expect(next).toHaveBeenCalledTimes(1);
    expect(off.lines.info).not.toHaveBeenCalled();
  });

  it('client IP only with includeIp', () => {
    const off = setup();
    run(off.mw, req(), new FakeRes());
    expect(off.lines.info.mock.calls[0][1]).not.toHaveProperty('ip');
    const on = setup({ accessLog: { includeIp: true } });
    run(on.mw, req(), new FakeRes());
    expect(on.lines.info.mock.calls[0][1].ip).toBe('10.0.0.1');
  });

  it('never throws into the response path, even if the logger does', () => {
    const { mw, lines } = setup();
    lines.info.mockImplementation(() => {
      throw new Error('logger down');
    });
    expect(() => run(mw, req(), new FakeRes())).not.toThrow();
  });

  it('keeps the request LogContext on the line even when `finish` fires outside it', async () => {
    const { mw, lines } = setup();
    let seen: unknown;
    lines.info.mockImplementation(async () => undefined);
    const res = new FakeRes();
    runWithLogContext({ userId: 'u1' }, () => {
      mw.use(req(), res as unknown as AccessResponse, () => undefined);
    });
    const { getLogContext } = await import('../context/log-context.store.js');
    lines.info.mockImplementation(() => {
      seen = getLogContext()?.userId;
    });
    // Emitted from OUTSIDE the request's async context.
    await new Promise<void>((resolve) =>
      setImmediate(() => {
        res.finish();
        resolve();
      }),
    );
    expect(seen).toBe('u1');
  });
});

describe('helpers', () => {
  it('isIgnoredPath uses segment boundaries', () => {
    expect(isIgnoredPath('/health', ['/health'])).toBe(true);
    expect(isIgnoredPath('/health/live', ['/health'])).toBe(true);
    expect(isIgnoredPath('/healthy', ['/health'])).toBe(false);
    expect(isIgnoredPath('/x', [])).toBe(false);
  });

  it('routeTemplate: express route + baseUrl, fastify routeOptions, or undefined', () => {
    expect(routeTemplate({ baseUrl: '/v1', route: { path: '/a/:id' } })).toBe(
      '/v1/a/:id',
    );
    expect(routeTemplate({ routeOptions: { url: '/b/:id' } })).toBe('/b/:id');
    expect(routeTemplate({ route: { path: /regex/ } })).toBeUndefined();
    // the middleware's own catch-all is not a handler route (a 404 "matches" it)
    for (const p of ['/{*splat}', '/*splat', '/*', '*'])
      expect(routeTemplate({ route: { path: p } })).toBeUndefined();
    expect(routeTemplate({ route: { path: '/files/{*rest}' } })).toBe(
      '/files/{*rest}',
    );
    expect(routeTemplate({})).toBeUndefined();
  });
});
