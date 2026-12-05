import { vi } from 'vitest';
import { getTraceContext } from './tracing.context.js';
import {
  CORRELATION_ID_HEADER,
  TracingHttpMiddleware,
} from './tracing.http.js';

const mw = new TracingHttpMiddleware();
const res = () => ({ setHeader: vi.fn(), headersSent: false });

describe('TracingHttpMiddleware', () => {
  it('binds a context for the rest of the request and echoes the correlation id', () => {
    const r = res();
    let seen: ReturnType<typeof getTraceContext>;
    mw.use({ headers: {} }, r, () => {
      seen = getTraceContext();
    });
    expect(seen!.correlationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.setHeader).toHaveBeenCalledWith(
      CORRELATION_ID_HEADER,
      seen!.correlationId,
    );
  });

  it('adopts a well-formed inbound x-correlation-id', () => {
    const r = res();
    let seen: ReturnType<typeof getTraceContext>;
    mw.use({ headers: { [CORRELATION_ID_HEADER]: 'req-abc-123' } }, r, () => {
      seen = getTraceContext();
    });
    expect(seen!.correlationId).toBe('req-abc-123');
  });

  it('does not trust a hostile inbound id (oversized / control characters) — a fresh one is generated', () => {
    for (const hostile of ['x'.repeat(5_000), 'a\r\nSet-Cookie: pwn=1', '']) {
      const r = res();
      let seen: ReturnType<typeof getTraceContext>;
      mw.use({ headers: { [CORRELATION_ID_HEADER]: hostile } }, r, () => {
        seen = getTraceContext();
      });
      expect(seen!.correlationId).not.toBe(hostile);
      expect(seen!.correlationId.length).toBeLessThanOrEqual(128);
      expect(seen!.correlationId).not.toMatch(/[\r\n]/);
    }
  });

  it('takes the first value of a repeated header', () => {
    const r = res();
    let seen: ReturnType<typeof getTraceContext>;
    mw.use(
      { headers: { [CORRELATION_ID_HEADER]: ['first-id', 'second-id'] } },
      r,
      () => {
        seen = getTraceContext();
      },
    );
    expect(seen!.correlationId).toBe('first-id');
  });

  it('never throws into the request: a failing response object still calls next()', () => {
    const next = vi.fn();
    const broken = {
      headersSent: false,
      setHeader: () => {
        throw new Error('socket closed');
      },
    };
    expect(() => mw.use({ headers: {} }, broken, next)).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not set a header after the headers were sent', () => {
    const r = { setHeader: vi.fn(), headersSent: true };
    mw.use({ headers: {} }, r, () => undefined);
    expect(r.setHeader).not.toHaveBeenCalled();
  });
});
