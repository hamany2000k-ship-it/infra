/**
 * Delivery guarantees of the 503 — runs on plain `node:http` (no Express) because the middleware only uses Node's own
 * `req`/`res` primitives, and a bare server exposes exactly what a client sees on the wire.
 */
import http from 'node:http';
import net from 'node:net';
import {
  createTimeoutMiddleware,
  type TimeoutEvent,
  type TimedOutRequest,
} from './timeout.middleware.js';
import type { NextFunction, Request, Response } from 'express';

async function serve(
  timeoutMs: number,
  options: Parameters<typeof createTimeoutMiddleware>[1] = {},
  respondAfterMs = 10_000,
) {
  const mw = createTimeoutMiddleware(timeoutMs, options);
  const server = http.createServer((req, res) => {
    mw(
      req as Request,
      res as unknown as Response,
      (() => {
        const t = setTimeout(() => {
          if (!(req as TimedOutRequest).timedOut) res.end('late-ok');
        }, respondAfterMs);
        t.unref();
      }) as NextFunction,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return { server, port: (server.address() as { port: number }).port };
}

function request(
  port: number,
  path = '/x?token=secret',
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    http
      .get({ port, path, agent: false }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
        );
      })
      .on('error', reject);
  });
}

describe('createTimeoutMiddleware() — delivery of the 503', () => {
  it('delivers a complete 503 in the Errors wire shape, with Retry-After and Connection: close', async () => {
    const { server, port } = await serve(60);
    try {
      const res = await request(port);
      expect(res.status).toBe(503);
      expect(JSON.parse(res.body)).toEqual({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Request exceeded 60ms',
      });
      expect(res.headers['retry-after']).toBe('1');
      expect(res.headers['connection']).toBe('close');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['content-type']).toContain('application/json');
      expect(Number(res.headers['content-length'])).toBe(
        Buffer.byteLength(res.body),
      );
    } finally {
      server.close();
    }
  });

  it('reports each timeout once through onTimeout, and a throwing observer cannot break the response', async () => {
    const events: TimeoutEvent[] = [];
    const { server, port } = await serve(40, {
      onTimeout: (e) => {
        events.push(e);
        throw new Error('observer exploded');
      },
    });
    try {
      const res = await request(port, '/orders?email=a@b.c');
      expect(res.status).toBe(503);
      expect(events).toHaveLength(1);
      expect(events[0]?.method).toBe('GET');
      expect(events[0]?.timeoutMs).toBe(40);
      expect(events[0]?.url).toBe('/orders?email=a@b.c'); // raw URL is handed over; callers strip the query before logging
    } finally {
      server.close();
    }
  });

  it('does not fire onTimeout or touch the response when the handler answers in time', async () => {
    const events: TimeoutEvent[] = [];
    const { server, port } = await serve(
      500,
      { onTimeout: (e) => void events.push(e) },
      5,
    );
    try {
      const res = await request(port);
      expect(res.status).toBe(200);
      expect(res.body).toBe('late-ok');
      await new Promise((r) => setTimeout(r, 600));
      expect(events).toHaveLength(0);
    } finally {
      server.close();
    }
  });

  it('closes the connection after the 503 so a retry cannot reuse a half-dead socket', async () => {
    const { server, port } = await serve(40);
    try {
      const closed = await new Promise<boolean>((resolve) => {
        const socket = net.connect(port, '127.0.0.1', () => {
          socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
        });
        socket.on('data', () => undefined);
        socket.on('close', () => resolve(true));
        setTimeout(() => resolve(false), 1500).unref();
      });
      expect(closed).toBe(true);
    } finally {
      server.close();
    }
  });
});

/** A handler that starts the response and then stalls: headers + one chunk are out, `end()` never comes. */
async function serveStalled(
  timeoutMs: number,
  options: Parameters<typeof createTimeoutMiddleware>[1] = {},
) {
  const mw = createTimeoutMiddleware(timeoutMs, options);
  const server = http.createServer((req, res) => {
    mw(
      req as Request,
      res as unknown as Response,
      (() => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: first\n\n');
      }) as NextFunction,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return { server, port: (server.address() as { port: number }).port };
}

/** Resolves with what the client saw: the first chunk, and whether the response ended cleanly or was cut. */
function readStalled(
  port: number,
  path = '/events',
): Promise<{ status: number; chunks: string; complete: boolean; ms: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    http
      .get({ port, path, agent: false }, (res) => {
        let chunks = '';
        res.on('data', (c) => (chunks += c));
        const done = (): void =>
          resolve({
            status: res.statusCode ?? 0,
            chunks,
            complete: res.complete,
            ms: Date.now() - started,
          });
        res.on('close', done);
        res.on('error', () => undefined); // an aborted response surfaces here AND as `close` — the close is what we assert on
      })
      .on('error', reject);
  });
}

describe('createTimeoutMiddleware() — after the first byte (R3 H3)', () => {
  it('cuts a response that started and then stalled: the client sees an ABORTED response, not a quietly truncated one', async () => {
    const events: TimeoutEvent[] = [];
    const { server, port } = await serveStalled(60, {
      onTimeout: (e) => void events.push(e),
    });
    try {
      const seen = await readStalled(port);
      expect(seen.status).toBe(200); // headers were already out — no status can be changed any more
      expect(seen.chunks).toContain('first');
      expect(seen.complete).toBe(false); // …so the only honest signal is the cut connection
      expect(events).toHaveLength(1);
      expect(events[0]?.phase).toBe('after-headers');
    } finally {
      server.close();
    }
  });

  it('a response that STARTS and finishes inside the budget is left alone', async () => {
    const events: TimeoutEvent[] = [];
    const mw = createTimeoutMiddleware(120, {
      onTimeout: (e) => void events.push(e),
    });
    const server = http.createServer((req, res) => {
      mw(
        req as Request,
        res as unknown as Response,
        (() => {
          res.writeHead(200);
          res.write('a');
          setTimeout(() => res.end('b'), 20);
        }) as NextFunction,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      const seen = await readStalled(
        (server.address() as { port: number }).port,
        '/x',
      );
      expect(seen.complete).toBe(true);
      expect(seen.chunks).toBe('ab');
      await new Promise((r) => setTimeout(r, 200)); // the timer was cleared on `finish`, so nothing fires afterwards
      expect(events).toHaveLength(0);
    } finally {
      server.close();
    }
  });

  it('a timeout that fires after the client went away does nothing', async () => {
    const events: TimeoutEvent[] = [];
    const { server, port } = await serve(150, {
      onTimeout: (e) => void events.push(e),
    });
    try {
      await new Promise<void>((resolve) => {
        const req = http.get({ port, agent: false }, () => undefined);
        req.on('error', () => undefined);
        setTimeout(() => {
          req.destroy(); // the client gives up long before the budget
          resolve();
        }, 30);
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(events).toHaveLength(0);
    } finally {
      server.close();
    }
  });
});

describe('createTimeoutMiddleware() — streamPaths (SSE / long-poll)', () => {
  const opts = (extra: Parameters<typeof createTimeoutMiddleware>[1] = {}) => ({
    streamPaths: ['/events'],
    streamMaxMs: 400,
    ...extra,
  });

  it('a stream route survives the ordinary budget…', async () => {
    const { server, port } = await serve(60, opts(), 150); // handler answers at 150ms: past requestMs, inside streamMaxMs
    try {
      const res = await request(port, '/events');
      expect(res.status).toBe(200);
      expect(res.body).toBe('late-ok');
    } finally {
      server.close();
    }
  });

  it('…while every other route is still cut at requestMs, including a sibling that merely starts with the prefix', async () => {
    const { server, port } = await serve(60, opts(), 150);
    try {
      expect((await request(port, '/orders')).status).toBe(503);
      expect((await request(port, '/events-admin')).status).toBe(503);
      expect((await request(port, '/api/events')).status).toBe(503);
    } finally {
      server.close();
    }
  });

  it('prefix matching ignores the query string', async () => {
    const { server, port } = await serve(60, opts(), 150);
    try {
      expect((await request(port, '/events/feed?x=1')).status).toBe(200);
      expect((await request(port, '/orders?next=/events')).status).toBe(503);
    } finally {
      server.close();
    }
  });

  it('is NOT exempt from a limit: a stream is cut at streamMaxMs, and the event says so', async () => {
    const events: TimeoutEvent[] = [];
    const { server, port } = await serveStalled(40, {
      streamPaths: ['/events'],
      streamMaxMs: 200,
      onTimeout: (e) => void events.push(e),
    });
    try {
      const seen = await readStalled(port, '/events');
      expect(seen.complete).toBe(false);
      expect(seen.ms).toBeGreaterThanOrEqual(150); // survived requestMs (40ms)…
      expect(seen.ms).toBeLessThan(2000); // …but not forever
      expect(events[0]).toMatchObject({
        stream: true,
        timeoutMs: 200,
        phase: 'after-headers',
      });
    } finally {
      server.close();
    }
  });

  it('a stream that never started answering gets the 503 with ITS budget in the message', async () => {
    const { server, port } = await serve(
      40,
      opts({ streamMaxMs: 120 }),
      10_000,
    );
    try {
      const res = await request(port, '/events');
      expect(res.status).toBe(503);
      expect(JSON.parse(res.body).message).toBe('Request exceeded 120ms');
    } finally {
      server.close();
    }
  });
});

describe('createTimeoutMiddleware() — observer failures are visible, not silent', () => {
  it('calls onObserverFailure when onTimeout throws, and the 503 is still delivered', async () => {
    let failures = 0;
    const { server, port } = await serve(40, {
      onTimeout: () => {
        throw new Error('logger exploded');
      },
      onObserverFailure: () => void (failures += 1),
    });
    try {
      expect((await request(port)).status).toBe(503);
      expect(failures).toBe(1);
    } finally {
      server.close();
    }
  });

  it('a throwing onObserverFailure cannot break the response either', async () => {
    const { server, port } = await serve(40, {
      onTimeout: () => {
        throw new Error('a');
      },
      onObserverFailure: () => {
        throw new Error('b');
      },
    });
    try {
      expect((await request(port)).status).toBe(503);
    } finally {
      server.close();
    }
  });

  it('never invents a traceId: with no real span the body has the four-field shape without one', async () => {
    const { server, port } = await serve(40);
    try {
      const body = JSON.parse((await request(port)).body) as Record<
        string,
        unknown
      >;
      expect(Object.keys(body).sort()).toEqual(['code', 'message']);
    } finally {
      server.close();
    }
  });
});
