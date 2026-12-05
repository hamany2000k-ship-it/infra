import { vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import {
  BadRequestException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  applyBodyParsers,
  pathMatchesPrefix,
  type BodyParserOptions,
  type RequestWithRawBody,
} from './body-parser.config.js';
import { normalizeBodyParserErrors } from './body-parser-error.middleware.js';

function post(
  port: number,
  path: string,
  body: string,
  contentType = 'application/json',
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        port,
        path,
        method: 'POST',
        headers: {
          'content-type': contentType,
          'content-length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: data }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return (server.address() as { port: number }).port;
}

describe('normalizeBodyParserErrors() (§6)', () => {
  it('converts a 413-shaped http-errors object into a real PayloadTooLargeException', () => {
    const next = vi.fn();
    const err = Object.assign(new Error('request entity too large'), {
      status: 413,
      type: 'entity.too.large',
    });
    normalizeBodyParserErrors(err, {} as never, {} as never, next);
    expect(next).toHaveBeenCalledWith(expect.any(PayloadTooLargeException));
    const passed = next.mock.calls[0][0] as PayloadTooLargeException;
    expect(passed.getStatus()).toBe(413);
  });

  it('converts a 400-shaped http-errors object (malformed JSON) into a real BadRequestException', () => {
    const next = vi.fn();
    const err = Object.assign(new SyntaxError('Unexpected token'), {
      status: 400,
    });
    normalizeBodyParserErrors(err, {} as never, {} as never, next);
    expect(next).toHaveBeenCalledWith(expect.any(BadRequestException));
  });

  it('passes through an unrecognized status unchanged, rather than inventing a mapping', () => {
    const next = vi.fn();
    const err = Object.assign(new Error('teapot'), { status: 418 });
    normalizeBodyParserErrors(err, {} as never, {} as never, next);
    expect(next).toHaveBeenCalledWith(err); // unchanged
  });

  it('never touches an error that is already a real HttpException (has getStatus)', () => {
    const next = vi.fn();
    const real = new BadRequestException('already real');
    normalizeBodyParserErrors(real, {} as never, {} as never, next);
    expect(next).toHaveBeenCalledWith(real); // the exact same instance, not re-wrapped
  });

  it('passes through a completely ordinary Error with no status at all', () => {
    const next = vi.fn();
    const err = new Error('something else entirely');
    normalizeBodyParserErrors(err, {} as never, {} as never, next);
    expect(next).toHaveBeenCalledWith(err);
  });
});

describe('applyBodyParsers() — real end-to-end behavior (§6)', () => {
  function buildApp(
    bodyLimit: string | number,
    rawBodyPaths: readonly string[] = ['/upload'],
  ): { app: express.Express; errors: unknown[] } {
    const app = express();
    const errors: unknown[] = [];
    applyBodyParsers(app, { limit: bodyLimit, rawBodyPaths });
    app.post('/upload', (req: RequestWithRawBody, res) => {
      res.json({
        ok: true,
        body: req.body,
        hasRawBody: Buffer.isBuffer(req.rawBody),
      });
    });
    // Express error-handling convention: a 4-arg function registered last catches whatever
    // normalizeBodyParserErrors (itself already applied inside applyBodyParsers) passed along.
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        errors.push(err);
        const status =
          err instanceof PayloadTooLargeException ||
          err instanceof BadRequestException
            ? err.getStatus()
            : 500;
        res.status(status).json({
          convertedToRealHttpException:
            err instanceof PayloadTooLargeException ||
            err instanceof BadRequestException,
        });
      },
    );
    return { app, errors };
  }

  it('parses a normal, well-sized JSON body and exposes rawBody for webhook verification', async () => {
    const { app } = buildApp('1mb');
    const server = http.createServer(app);
    const port = await listen(server);
    try {
      const res = await post(port, '/upload', JSON.stringify({ x: 1 }));
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body);
      expect(parsed).toEqual({ ok: true, body: { x: 1 }, hasRawBody: true });
    } finally {
      server.close();
    }
  });

  it('an oversized body is rejected as a real, recognizable HttpException (413)', async () => {
    const { app } = buildApp('10b');
    const server = http.createServer(app);
    const port = await listen(server);
    try {
      const res = await post(
        port,
        '/upload',
        JSON.stringify({ data: 'x'.repeat(1000) }),
      );
      expect(res.status).toBe(413);
      expect(JSON.parse(res.body).convertedToRealHttpException).toBe(true);
    } finally {
      server.close();
    }
  });

  it('malformed JSON (within the size limit) is rejected as a real, recognizable HttpException (400)', async () => {
    const { app } = buildApp('1mb'); // generous limit — isolates the malformed-JSON path specifically
    const server = http.createServer(app);
    const port = await listen(server);
    try {
      const res = await post(port, '/upload', '{ not valid json');
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).convertedToRealHttpException).toBe(true);
    } finally {
      server.close();
    }
  });

  it('bodyLimit is passed straight through to express — "1kb" behaves as express itself defines it', async () => {
    const { app } = buildApp('1kb');
    const server = http.createServer(app);
    const port = await listen(server);
    try {
      const withinLimit = await post(
        port,
        '/upload',
        JSON.stringify({ data: 'x'.repeat(100) }),
      );
      expect(withinLimit.status).toBe(200);
      const overLimit = await post(
        port,
        '/upload',
        JSON.stringify({ data: 'x'.repeat(2000) }),
      );
      expect(overLimit.status).toBe(413);
    } finally {
      server.close();
    }
  });
});

describe('normalizeBodyParserErrors() — client-facing messages and 415', () => {
  it('converts a 415 (unsupported charset/encoding) into a real UnsupportedMediaTypeException', () => {
    const next = vi.fn();
    const err = Object.assign(new Error('unsupported charset "UTF-1000"'), {
      status: 415,
      type: 'charset.unsupported',
    });
    normalizeBodyParserErrors(err, {} as never, {} as never, next);
    expect(next).toHaveBeenCalledWith(
      expect.any(UnsupportedMediaTypeException),
    );
  });

  it("never echoes the JSON parser's own message to the client, but keeps the original as `cause` for the log", () => {
    const next = vi.fn();
    const err = Object.assign(
      new SyntaxError('Unexpected token } in JSON at position 17'),
      { status: 400 },
    );
    normalizeBodyParserErrors(err, {} as never, {} as never, next);
    const passed = next.mock.calls[0][0] as BadRequestException;
    expect(JSON.stringify(passed.getResponse())).not.toContain('position 17');
    expect(passed.cause).toBe(err);
  });
});

describe('applyBodyParsers() — limit handling (R3 H1)', () => {
  it('a number is used as BYTES, exactly', async () => {
    const app = express();
    applyBodyParsers(app, { limit: 64 });
    app.use((req, res) => void res.json({ body: req.body }));
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        res
          .status((err as { getStatus?: () => number }).getStatus?.() ?? 500)
          .json({ error: true });
      },
    );
    const server = http.createServer(app);
    const port = await listen(server);
    try {
      const small = JSON.stringify({ d: 'x'.repeat(20) }); // 28 bytes
      const large = JSON.stringify({ d: 'x'.repeat(100) }); // 108 bytes
      expect((await post(port, '/', small)).status).toBe(200);
      expect((await post(port, '/', large)).status).toBe(413);
    } finally {
      server.close();
    }
  });

  it('a string is parsed strictly: "none" and "MiB" units — which body-parser would turn into NO limit / 10 bytes — throw at once', () => {
    for (const bad of ['none', 'Infinity', '10MiB', '', 'abc', '1 megabyte']) {
      expect(() => applyBodyParsers(express(), { limit: bad }), bad).toThrow(
        /Invalid body limit/,
      );
    }
  });

  it('a non-positive or non-finite number throws instead of becoming "no limit"', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () => applyBodyParsers(express(), { limit: bad }),
        String(bad),
      ).toThrow(/Invalid body limit/);
    }
  });

  it('the legacy positional forms (limit only) still work', () => {
    expect(() => applyBodyParsers(express(), '1mb')).not.toThrow();
    expect(() => applyBodyParsers(express(), 1024)).not.toThrow();
  });
});

describe('pathMatchesPrefix()', () => {
  it('matches the prefix itself and anything beneath it, never a sibling that merely starts with it', () => {
    expect(pathMatchesPrefix('/webhooks', '/webhooks')).toBe(true);
    expect(pathMatchesPrefix('/webhooks/stripe', '/webhooks')).toBe(true);
    expect(pathMatchesPrefix('/webhooks-admin', '/webhooks')).toBe(false);
    expect(pathMatchesPrefix('/api/webhooks', '/webhooks')).toBe(false);
  });
  it('tolerates a trailing slash on the configured prefix', () => {
    expect(pathMatchesPrefix('/webhooks/x', '/webhooks/')).toBe(true);
  });
});

describe('applyBodyParsers() — raw body capture and parser options', () => {
  function build(options: BodyParserOptions): express.Express {
    const app = express();
    applyBodyParsers(app, options);
    app.use((req: RequestWithRawBody, res) => {
      // no path pattern: '*' is invalid on Express 5 (path-to-regexp v8)
      res.json({
        body: req.body,
        raw: req.rawBody === undefined ? null : req.rawBody.toString(),
      });
    });
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        res
          .status((err as { getStatus?: () => number }).getStatus?.() ?? 500)
          .json({ error: true });
      },
    );
    return app;
  }
  async function send(
    app: express.Express,
    path: string,
    body: string,
    contentType: string,
  ) {
    const server = http.createServer(app);
    const port = await listen(server);
    try {
      const res = await post(port, path, body, contentType);
      return {
        status: res.status,
        json: res.body ? JSON.parse(res.body) : undefined,
      };
    } finally {
      server.close();
    }
  }

  it('with no rawBodyPaths, captures NOTHING — no request keeps a second copy of its body (R3 M1)', async () => {
    for (const options of [
      { limit: '1mb' },
      { limit: 1_048_576 },
      { limit: '1mb', rawBodyPaths: [] },
    ] as BodyParserOptions[]) {
      const r = await send(
        build(options),
        '/anything',
        '{"a":1}',
        'application/json',
      );
      expect(r.json).toEqual({ body: { a: 1 }, raw: null });
    }
  });

  it('with rawBodyPaths, captures ONLY under those prefixes', async () => {
    const app = build({ limit: '1mb', rawBodyPaths: ['/webhooks'] });
    expect(
      (await send(app, '/webhooks/stripe', '{"a":1}', 'application/json')).json
        .raw,
    ).toBe('{"a":1}');
    expect(
      (await send(app, '/orders', '{"a":1}', 'application/json')).json,
    ).toEqual({ body: { a: 1 }, raw: null });
  });

  it('the query string does not influence prefix matching', async () => {
    const app = build({ limit: '1mb', rawBodyPaths: ['/webhooks'] });
    expect(
      (await send(app, '/orders?next=/webhooks', '{}', 'application/json')).json
        .raw,
    ).toBeNull();
  });

  it('captures and parses application/*+json bodies (e.g. CloudEvents)', async () => {
    const r = await send(
      build({ limit: '1mb', rawBodyPaths: ['/events'] }),
      '/events',
      '{"id":"e1"}',
      'application/cloudevents+json',
    );
    expect(r.json).toEqual({ body: { id: 'e1' }, raw: '{"id":"e1"}' });
  });

  it('captures form bodies too (Slack/Twilio-style signatures cover the raw urlencoded string)', async () => {
    const r = await send(
      build({ limit: '1mb', rawBodyPaths: ['/hook'] }),
      '/hook',
      'a=1&b=two',
      'application/x-www-form-urlencoded',
    );
    expect(r.json).toEqual({ body: { a: '1', b: 'two' }, raw: 'a=1&b=two' });
  });

  it('urlencoded uses the simple parser by default: no nested objects from a=b[c]=d', async () => {
    const r = await send(
      build({ limit: '1mb' }),
      '/hook',
      'user[name]=x',
      'application/x-www-form-urlencoded',
    );
    expect(r.json.body).toEqual({ 'user[name]': 'x' });
  });

  it('urlencodedExtended:true opts back into nested parsing', async () => {
    const r = await send(
      build({ limit: '1mb', urlencodedExtended: true }),
      '/hook',
      'user[name]=x',
      'application/x-www-form-urlencoded',
    );
    expect(r.json.body).toEqual({ user: { name: 'x' } });
  });

  it('parameterLimit rejects a form with too many fields (413)', async () => {
    const body = Array.from({ length: 11 }, (_, i) => `k${i}=v`).join('&');
    const r = await send(
      build({ limit: '1mb', parameterLimit: 10 }),
      '/hook',
      body,
      'application/x-www-form-urlencoded',
    );
    expect(r.status).toBe(413);
  });
});
