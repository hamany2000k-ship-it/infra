import { vi } from 'vitest';
import type { LogEntry } from '../../logger.port.js';
import {
  SENTRY_DATA_COLLECTION,
  SENTRY_INTEGRATIONS_TO_DROP,
  SentryTransport,
  type SentryTransportOptions,
} from './sentry.transport.js';

function fakeSdk() {
  const scope = { setLevel: vi.fn(), setTag: vi.fn(), setUser: vi.fn() };
  const sdk = {
    init: vi.fn(),
    withScope: vi.fn((fn: (s: typeof scope) => void) => fn(scope)),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    addBreadcrumb: vi.fn(),
    close: vi.fn(async () => true),
  };
  return { sdk, scope };
}

const BASE: SentryTransportOptions = {
  dsn: 'https://k@o0.ingest.sentry.io/1',
  environment: 'test',
};

async function make(
  extra: Partial<SentryTransportOptions> = {},
  fake = fakeSdk(),
) {
  const t = await SentryTransport.create(
    { ...BASE, ...extra },
    undefined,
    async () => fake.sdk,
  );
  if (!t) throw new Error('create() returned undefined');
  return { t, ...fake };
}

const entry = (over: Partial<LogEntry>): LogEntry => ({
  timestamp: 't',
  level: 'error',
  message: 'boom',
  ...over,
});
const dbError = {
  name: 'DbError',
  message: 'down',
  stack: 'DbError: down\n    at query (db.js:1:1)',
};

describe('SentryTransport.create — Sentry 11 init', () => {
  it('uses v11 options only: no sendDefaultPii / skipOpenTelemetrySetup / tracesSampleRate', async () => {
    const { sdk } = await make({ release: 'abc123' });
    const opts = sdk.init.mock.calls[0][0] as Record<string, unknown>;
    expect(opts).not.toHaveProperty('sendDefaultPii');
    expect(opts).not.toHaveProperty('skipOpenTelemetrySetup');
    expect(opts).not.toHaveProperty('tracesSampleRate');
    expect(opts.enableOpenTelemetrySetup).toBe(false);
    expect(opts.attachStacktrace).toBe(false);
    expect(opts.release).toBe('abc123');
    expect(opts.environment).toBe('test');
  });

  it('dataCollection switches EVERYTHING off (v11 defaults to collecting it all)', async () => {
    const { sdk } = await make();
    const dc = (
      sdk.init.mock.calls[0][0] as { dataCollection: Record<string, unknown> }
    ).dataCollection;
    expect(dc).toEqual(SENTRY_DATA_COLLECTION);
    expect(dc.userInfo).toBe(false);
    expect(dc.cookies).toBe(false);
    expect(dc.httpHeaders).toBe(false);
    expect(dc.httpBodies).toEqual([]);
    expect(dc.databaseQueryData).toBe(false);
    expect(dc.stackFrameVariables).toBe(false);
  });

  it('omits `release` entirely when none is configured', async () => {
    const { sdk } = await make();
    expect(sdk.init.mock.calls[0][0]).not.toHaveProperty('release');
  });

  it('drops the integrations the application already owns and keeps the rest', async () => {
    const { sdk, t } = await make();
    const opts = sdk.init.mock.calls[0][0] as {
      integrations: (d: Array<{ name: string }>) => Array<{ name: string }>;
    };
    const kept = opts
      .integrations([
        { name: 'Http' },
        { name: 'OnUncaughtException' },
        { name: 'Console' },
        { name: 'LocalVariablesAsync' },
        { name: 'Dedupe' },
        { name: 'LinkedErrors' },
      ])
      .map((i) => i.name);
    expect(kept).toEqual(['Dedupe', 'LinkedErrors']);
    // Names the SDK did not report are surfaced (stale after a rename), not silently ignored.
    expect(t.integrationDropMisses).toEqual(
      SENTRY_INTEGRATIONS_TO_DROP.filter(
        (n) =>
          ![
            'Http',
            'OnUncaughtException',
            'Console',
            'LocalVariablesAsync',
          ].includes(n),
      ),
    );
  });

  it('never throws: a missing SDK / failing init reports via onFailure and returns undefined', async () => {
    const onFailure = vi.fn();
    const t = await SentryTransport.create(BASE, onFailure, async () => {
      throw new Error('Cannot find module');
    });
    expect(t).toBeUndefined();
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('sdkOverrides are merged last (test seam)', async () => {
    const transport = vi.fn();
    const { sdk } = await make({ sdkOverrides: { transport } });
    expect(
      (sdk.init.mock.calls[0][0] as { transport: unknown }).transport,
    ).toBe(transport);
  });
});

describe('SentryTransport.write — what is sent', () => {
  it('ERROR/FATAL become events with a reconstructed Error; the stack is preserved', async () => {
    const { t, sdk, scope } = await make();
    t.write(entry({ correlationId: 'c1', traceId: 't1', error: dbError }));
    t.write(entry({ level: 'fatal', message: 'no error arg' }));
    expect(sdk.captureException).toHaveBeenCalledTimes(1);
    const sent = sdk.captureException.mock.calls[0][0] as Error;
    expect(sent.name).toBe('DbError');
    expect(sent.stack).toContain('at query');
    expect(sdk.captureMessage).toHaveBeenCalledWith('no error arg', 'fatal');
    expect(scope.setTag).toHaveBeenCalledWith('correlationId', 'c1');
    expect(scope.setTag).toHaveBeenCalledWith('traceId', 't1');
  });

  it('WARN is a breadcrumb; trace/debug/info are ignored', async () => {
    const { t, sdk } = await make();
    t.write(entry({ level: 'warn', message: 'careful', module: 'billing' }));
    for (const level of ['trace', 'debug', 'info'] as const)
      t.write(entry({ level, message: level }));
    expect(sdk.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(sdk.addBreadcrumb.mock.calls[0][0]).toMatchObject({
      level: 'warning',
      category: 'billing',
    });
    expect(sdk.captureException).not.toHaveBeenCalled();
    expect(sdk.captureMessage).not.toHaveBeenCalled();
  });

  it('AUDIT never reaches Sentry — not as an event, not as a breadcrumb', async () => {
    const { t, sdk } = await make();
    t.write(
      entry({
        level: 'audit',
        message: 'patient record exported',
        userId: 'u1',
      }),
    );
    expect(sdk.addBreadcrumb).not.toHaveBeenCalled();
    expect(sdk.captureMessage).not.toHaveBeenCalled();
    expect(sdk.captureException).not.toHaveBeenCalled();
    expect(sdk.withScope).not.toHaveBeenCalled();
  });

  it('attaches only the user id', async () => {
    const { t, scope } = await make();
    t.write(entry({ userId: 'u9', error: dbError }));
    expect(scope.setUser).toHaveBeenCalledWith({ id: 'u9' });
  });

  it('an SDK failure is isolated and visible through health()', async () => {
    const { t, sdk } = await make();
    sdk.withScope.mockImplementation(() => {
      throw new Error('sdk exploded');
    });
    expect(() => t.write(entry({ error: dbError }))).not.toThrow();
    expect(t.health()).toEqual({ healthy: false, message: 'sdk exploded' });
    sdk.withScope.mockImplementation((fn) =>
      fn({ setLevel() {}, setTag() {}, setUser() {} } as never),
    );
    t.write(entry({ message: 'fine again' }));
    expect(t.health().healthy).toBe(true);
  });
});

describe('SentryTransport — per-fingerprint rate limit', () => {
  it('sends one event per fingerprint per window, then reports how many were suppressed', async () => {
    let now = 1_000_000;
    const { t, sdk, scope } = await make({
      now: () => now,
      dedupeWindowMs: 60_000,
    });
    for (let i = 0; i < 5; i++) t.write(entry({ error: dbError }));
    expect(sdk.captureException).toHaveBeenCalledTimes(1);
    expect(t.suppressedEvents).toBe(4);

    now += 60_001;
    t.write(entry({ error: dbError }));
    expect(sdk.captureException).toHaveBeenCalledTimes(2);
    expect(scope.setTag).toHaveBeenCalledWith('suppressedCount', '4');
  });

  it('different errors are not suppressed by each other', async () => {
    const { t, sdk } = await make();
    t.write(entry({ error: dbError }));
    t.write(entry({ error: { ...dbError, message: 'other' } }));
    t.write(entry({ message: 'plain one' }));
    t.write(entry({ message: 'plain two' }));
    expect(sdk.captureException).toHaveBeenCalledTimes(2);
    expect(sdk.captureMessage).toHaveBeenCalledTimes(2);
  });

  it('dedupeWindowMs: 0 disables the limiter', async () => {
    const { t, sdk } = await make({ dedupeWindowMs: 0 });
    for (let i = 0; i < 3; i++) t.write(entry({ error: dbError }));
    expect(sdk.captureException).toHaveBeenCalledTimes(3);
  });

  it('memory stays bounded under a storm of distinct fingerprints', async () => {
    const { t, sdk } = await make();
    for (let i = 0; i < 2000; i++) t.write(entry({ message: `unique ${i}` }));
    expect(sdk.captureMessage).toHaveBeenCalledTimes(2000);
  });
});

describe('SentryTransport — beforeSend scrubbing', () => {
  const beforeSendOf = async (scrubText?: (t: string) => string) => {
    const { sdk } = await make(scrubText ? { scrubText } : {});
    return (
      sdk.init.mock.calls[0][0] as {
        beforeSend: (
          e: Record<string, unknown>,
        ) => Record<string, unknown> | null;
      }
    ).beforeSend;
  };

  it('runs the logger redactor over message and exception text, and strips request/user payloads', async () => {
    const beforeSend = await beforeSendOf((s) =>
      s.replace(/secret-\w+/g, '[REDACTED]'),
    );
    const out = beforeSend({
      message: 'failed with secret-abc',
      exception: { values: [{ value: 'token secret-xyz rejected' }] },
      request: { headers: { cookie: 'a=b' }, data: { password: 'x' } },
      user: { id: 'u1', email: 'a@b.c', ip_address: '1.2.3.4' },
    })!;
    expect(out.message).toBe('failed with [REDACTED]');
    expect(
      (out.exception as { values: Array<{ value: string }> }).values[0].value,
    ).toBe('token [REDACTED] rejected');
    expect(out).not.toHaveProperty('request');
    expect(out.user).toEqual({ id: 'u1' });
  });

  it('FAILS CLOSED: if scrubbing throws, the event is dropped rather than sent raw', async () => {
    const beforeSend = await beforeSendOf(() => {
      throw new Error('scrubber bug');
    });
    expect(beforeSend({ message: 'sensitive' })).toBeNull();
  });
});

describe('SentryTransport.close', () => {
  it('flushes through the SDK and never throws if the flush fails', async () => {
    const { t, sdk } = await make();
    await t.close();
    expect(sdk.close).toHaveBeenCalledWith(2000);
    sdk.close.mockRejectedValueOnce(new Error('network down'));
    await expect(t.close()).resolves.toBeUndefined();
  });
});
