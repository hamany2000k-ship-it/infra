import {
  httpConfigSchema,
  MAX_BODY_LIMIT_BYTES,
  parseBodyLimit,
} from './http.schema.js';

const parse = (input: unknown) => httpConfigSchema.safeParse(input);
const ok = (input: unknown) => {
  const r = parse(input);
  if (!r.success) throw new Error(JSON.stringify(r.error.issues));
  return r.data;
};
const issuePaths = (input: unknown): string[] => {
  const r = parse(input);
  return r.success ? [] : r.error.issues.map((i) => i.path.join('.'));
};

const minimal = { cors: { origins: 'https://app.example.com' } };

describe('httpConfigSchema', () => {
  describe('defaults', () => {
    it('applies every documented default', () => {
      const c = ok(minimal);
      expect(c.cors).toEqual({
        origins: ['https://app.example.com'],
        credentials: false,
        maxAgeSeconds: 7200,
      });
      expect(c.bodyLimit).toBe(1024 * 1024); // bytes — the parsers receive a number, never a string to re-interpret
      expect(c.urlencoded).toEqual({ extended: false, parameterLimit: 100 });
      expect(c.rawBody.paths).toEqual([]); // empty = capture NOTHING
      expect(c.timeout).toEqual({
        requestMs: 30000,
        streamPaths: [],
        streamMaxMs: 3_600_000,
      });
      expect('correlationHeader' in c).toBe(false); // Tracing owns the header name
      expect(c.clientVersionHeader).toBe('x-client-version');
      // `failWithoutProvider` is UNSET by default: the controller decides (closed in production, open elsewhere)
      expect(c.health).toEqual({
        exposeDetails: false,
        readinessCacheMs: 1000,
        readinessTimeoutMs: 3000,
      });
      expect(c.health.failWithoutProvider).toBeUndefined();
      expect(c.shutdown).toEqual({
        drainDelayMs: 0,
        timeoutMs: 30_000,
        closeTimeoutMs: 10_000,
      });
    });

    it('cors.origins is required (no implicit allow-all)', () => {
      expect(issuePaths({})).toContain('cors');
    });
  });

  describe('cors.origins', () => {
    it('parses a comma-separated list and trims entries', () => {
      expect(
        ok({
          cors: { origins: 'https://a.example.com , http://localhost:3000' },
        }).cors.origins,
      ).toEqual(['https://a.example.com', 'http://localhost:3000']);
    });

    it("accepts the literal '*'", () => {
      expect(ok({ cors: { origins: '*' } }).cors.origins).toEqual(['*']);
    });

    it('rejects values that can never equal a browser Origin header (path, trailing slash, default port)', () => {
      for (const bad of [
        'https://a.example.com/',
        'https://a.example.com/app',
        'https://a.example.com:443',
        'http://a.example.com:80',
      ]) {
        expect(issuePaths({ cors: { origins: bad } }).length).toBeGreaterThan(
          0,
        );
      }
    });

    it('rejects non-URLs', () => {
      expect(
        issuePaths({ cors: { origins: 'app.example.com' } }).length,
      ).toBeGreaterThan(0);
    });
  });

  describe('credentials + wildcard (§5, §7.3)', () => {
    it('is rejected at boot, and the issue points at credentials', () => {
      expect(
        issuePaths({ cors: { origins: '*', credentials: 'true' } }),
      ).toContain('cors.credentials');
    });
    it('credentials with an explicit origin list is fine', () => {
      expect(
        ok({ cors: { origins: 'https://a.example.com', credentials: 'true' } })
          .cors.credentials,
      ).toBe(true);
    });
    it('wildcard without credentials is fine', () => {
      expect(
        ok({ cors: { origins: '*', credentials: 'false' } }).cors.credentials,
      ).toBe(false);
    });
  });

  describe('numbers', () => {
    it('coerces env strings', () => {
      const c = ok({
        ...minimal,
        timeout: { requestMs: '15000' },
        cors: { origins: 'https://a.example.com', maxAgeSeconds: '600' },
      });
      expect(c.timeout.requestMs).toBe(15000);
      expect(c.cors.maxAgeSeconds).toBe(600);
    });
    it('rejects non-positive timeouts and out-of-range values', () => {
      expect(issuePaths({ ...minimal, timeout: { requestMs: '0' } })).toContain(
        'timeout.requestMs',
      );
      expect(
        issuePaths({ ...minimal, timeout: { requestMs: '-5' } }),
      ).toContain('timeout.requestMs');
      expect(
        issuePaths({
          cors: { origins: 'https://a.example.com', maxAgeSeconds: '999999' },
        }),
      ).toContain('cors.maxAgeSeconds');
      expect(
        issuePaths({ ...minimal, urlencoded: { parameterLimit: '0' } }),
      ).toContain('urlencoded.parameterLimit');
      expect(
        issuePaths({ ...minimal, health: { readinessTimeoutMs: '5' } }),
      ).toContain('health.readinessTimeoutMs');
    });
  });

  describe('bodyLimit (R3 H1)', () => {
    const limitOf = (text: string) =>
      ok({ ...minimal, bodyLimit: text }).bodyLimit;

    it.each(
      [
        ['1mb', 1024 ** 2],
        ['512kb', 512 * 1024],
        ['2MB', 2 * 1024 ** 2],
        ['1.5mb', 1.5 * 1024 ** 2],
        ['1 mb', 1024 ** 2],
        ['100b', 100],
        ['64 B', 64],
        ['1gb', 1024 ** 3 > MAX_BODY_LIMIT_BYTES ? Number.NaN : 1024 ** 3],
      ].filter(([, bytes]) => !Number.isNaN(bytes)),
    )('%s → %i bytes', (text, bytes) => {
      expect(limitOf(text as string)).toBe(bytes);
    });

    it.each([
      'none',
      'NONE',
      'Infinity',
      '10MiB',
      '10 MiB',
      '1m',
      'mb',
      '',
      ' ',
      '-1mb',
      '0',
      '0kb',
      '1e3kb',
      '1.5b',
      '1mb2',
      '1,000kb',
      '0x10kb',
      '1tb',
      'unlimited',
    ])(
      'rejects %j — each of these either REMOVES the limit or distorts it in body-parser',
      (text) => {
        expect(issuePaths({ ...minimal, bodyLimit: text })).toContain(
          'bodyLimit',
        );
      },
    );

    it('rejects anything above the ceiling, accepts the ceiling itself', () => {
      expect(limitOf(`${MAX_BODY_LIMIT_BYTES / 1024 ** 2}mb`)).toBe(
        MAX_BODY_LIMIT_BYTES,
      );
      expect(issuePaths({ ...minimal, bodyLimit: '101mb' })).toContain(
        'bodyLimit',
      );
      expect(issuePaths({ ...minimal, bodyLimit: '1gb' })).toContain(
        'bodyLimit',
      );
    });

    it('rejects an over-long value without parsing it', () => {
      expect(
        issuePaths({ ...minimal, bodyLimit: `1${'0'.repeat(100)}b` }),
      ).toContain('bodyLimit');
    });

    it('parseBodyLimit agrees with what body-parser (the `bytes` package) makes of every accepted form', async () => {
      const { createRequire } = await import('node:module');
      const bytesPackage = createRequire(import.meta.url).resolve(
        'body-parser',
      );
      const bytes = createRequire(bytesPackage)('bytes') as {
        parse(v: string): number | null;
      };
      for (const text of [
        '1mb',
        '512kb',
        '2MB',
        '1.5mb',
        '1 mb',
        '100b',
        '64 B',
        '3gb',
        '1.25kb',
      ]) {
        expect(parseBodyLimit(text)).toBe(
          Math.floor(bytes.parse(text) as number),
        );
      }
    });
  });

  describe('timeout streaming options', () => {
    it('streamPaths is a CSV of path prefixes; streamMaxMs is bounded', () => {
      const c = ok({
        ...minimal,
        timeout: { streamPaths: '/events, /api/stream', streamMaxMs: '60000' },
      });
      expect(c.timeout.streamPaths).toEqual(['/events', '/api/stream']);
      expect(c.timeout.streamMaxMs).toBe(60_000);
    });
    it('rejects relative, wildcard and query-carrying prefixes, and an absurd lifetime', () => {
      for (const bad of ['events', '/ev*nts', '/events?x=1', '/a b'])
        expect(
          issuePaths({ ...minimal, timeout: { streamPaths: bad } }).length,
        ).toBeGreaterThan(0);
      expect(
        issuePaths({ ...minimal, timeout: { streamMaxMs: '10' } }),
      ).toContain('timeout.streamMaxMs');
      expect(
        issuePaths({ ...minimal, timeout: { streamMaxMs: '999999999999' } }),
      ).toContain('timeout.streamMaxMs');
    });
  });

  describe('shutdown (§12)', () => {
    it('parses the three budgets from strings, like every other env-sourced number', () => {
      const c = ok({
        ...minimal,
        shutdown: {
          drainDelayMs: '5000',
          timeoutMs: '45000',
          closeTimeoutMs: '15000',
        },
      });
      expect(c.shutdown).toEqual({
        drainDelayMs: 5000,
        timeoutMs: 45_000,
        closeTimeoutMs: 15_000,
      });
    });

    it('rejects a drain budget SHORTER than the request budget — a deploy would cut requests still within their own time limit', () => {
      expect(
        issuePaths({
          ...minimal,
          timeout: { requestMs: '30000' },
          shutdown: { timeoutMs: '10000' },
        }),
      ).toContain('shutdown.timeoutMs');
      expect(
        issuePaths({
          ...minimal,
          timeout: { requestMs: '30000' },
          shutdown: { timeoutMs: '30000' },
        }),
      ).toEqual([]); // equal is fine
      expect(
        issuePaths({
          ...minimal,
          timeout: { requestMs: '5000' },
          shutdown: { timeoutMs: '10000' },
        }),
      ).toEqual([]);
    });

    it('the default drain budget is not violated by a raised request budget alone — the operator is told to raise both', () => {
      expect(
        issuePaths({ ...minimal, timeout: { requestMs: '60000' } }),
      ).toContain('shutdown.timeoutMs');
    });

    it('bounds every value', () => {
      for (const bad of [
        { drainDelayMs: '-1' },
        { drainDelayMs: '999999' },
        { timeoutMs: '10' },
        { closeTimeoutMs: '0' },
        { timeoutMs: '99999999' },
      ]) {
        expect(
          issuePaths({ ...minimal, shutdown: bad }).length,
          JSON.stringify(bad),
        ).toBeGreaterThan(0);
      }
    });
  });

  describe('clientVersionHeader', () => {
    it('must be a lowercase header token — Node lowercases incoming names, so anything else would never match', () => {
      expect(
        ok({ ...minimal, clientVersionHeader: 'x-app-version' })
          .clientVersionHeader,
      ).toBe('x-app-version');
      for (const bad of [
        'X-App-Version',
        'x app',
        'x-app:version',
        '',
        'a'.repeat(65),
      ]) {
        expect(issuePaths({ ...minimal, clientVersionHeader: bad })).toContain(
          'clientVersionHeader',
        );
      }
    });
  });

  describe('rawBody.paths', () => {
    it('parses a CSV of absolute path prefixes', () => {
      expect(
        ok({
          ...minimal,
          rawBody: { paths: '/webhooks, /integrations/stripe' },
        }).rawBody.paths,
      ).toEqual(['/webhooks', '/integrations/stripe']);
    });
    it('rejects relative or whitespace-containing prefixes', () => {
      expect(
        issuePaths({ ...minimal, rawBody: { paths: 'webhooks' } }).length,
      ).toBeGreaterThan(0);
      expect(
        issuePaths({ ...minimal, rawBody: { paths: '/web hooks' } }).length,
      ).toBeGreaterThan(0);
    });
  });

  describe('health', () => {
    it('parses booleans from env strings', () => {
      const c = ok({
        ...minimal,
        health: {
          exposeDetails: 'true',
          failWithoutProvider: '1',
          readinessCacheMs: '0',
        },
      });
      expect(c.health.exposeDetails).toBe(true);
      expect(c.health.failWithoutProvider).toBe(true);
      expect(c.health.readinessCacheMs).toBe(0);
    });
    it('failWithoutProvider keeps an explicit false distinct from "unset"', () => {
      expect(
        ok({ ...minimal, health: { failWithoutProvider: 'false' } }).health
          .failWithoutProvider,
      ).toBe(false);
      expect(ok(minimal).health.failWithoutProvider).toBeUndefined();
    });
  });
});
