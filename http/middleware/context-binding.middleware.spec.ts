import { vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { CORRELATION_ID_HEADER, getTraceContext } from '../../tracing/index.js';
import {
  CORRELATION_HEADER,
  createContextBindingMiddleware,
} from './context-binding.middleware.js';

function run(inbound?: string | string[]) {
  const headers: Record<string, string | string[] | undefined> =
    inbound === undefined ? {} : { [CORRELATION_HEADER]: inbound };
  const req = { headers } as unknown as Request;
  const sent: Record<string, string> = {};
  const res = {
    headersSent: false,
    setHeader: (k: string, v: string) => void (sent[k.toLowerCase()] = v),
  } as unknown as Response;
  let inside: string | undefined;
  createContextBindingMiddleware()(req, res, (() => {
    inside = getTraceContext()?.correlationId;
  }) as NextFunction);
  return { req, sent, inside };
}

describe('createContextBindingMiddleware() — one request, one correlation id', () => {
  it("uses Tracing's own header constant — and the documented wire name — so the two modules cannot drift apart", () => {
    expect(CORRELATION_HEADER).toBe(CORRELATION_ID_HEADER);
    expect(CORRELATION_HEADER).toBe('x-correlation-id');
  });

  it('mints an id when none arrives, binds it for the rest of the chain, echoes it, and writes it back to the request', () => {
    const { req, sent, inside } = run();
    expect(inside).toMatch(/\S+/);
    expect(sent[CORRELATION_HEADER]).toBe(inside);
    expect(req.headers[CORRELATION_HEADER]).toBe(inside); // Tracing's later middleware adopts THIS id instead of minting a second one
  });

  it('adopts a well-formed inbound id', () => {
    const { inside, sent } = run('client-req-12345');
    expect(inside).toBe('client-req-12345');
    expect(sent[CORRELATION_HEADER]).toBe('client-req-12345');
  });

  it('never trusts a hostile inbound id: CRLF, oversized and non-ASCII values are replaced, not echoed', () => {
    for (const hostile of [
      'abc\r\nSet-Cookie: x=1',
      'a'.repeat(5000),
      'معرّف-الطلب',
      '<script>alert(1)</script>',
      ' ',
    ]) {
      const { inside, sent } = run(hostile);
      expect(inside).toBeDefined();
      expect(inside).not.toBe(hostile);
      expect(sent[CORRELATION_HEADER]).toBe(inside);
      expect(sent[CORRELATION_HEADER]).not.toMatch(/[\r\n<>]/);
    }
  });

  it('takes the first value when the header is repeated', () => {
    expect(run(['first-id-1', 'second-id-2']).inside).toBe('first-id-1');
  });

  it('does not touch the response once headers are already sent', () => {
    const req = { headers: {} } as unknown as Request;
    const setHeader = vi.fn();
    const res = { headersSent: true, setHeader } as unknown as Response;
    const next = vi.fn();
    createContextBindingMiddleware()(req, res, next as NextFunction);
    expect(setHeader).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('never throws into the request path: a failing response still lets the request continue (Tracing is non-critical)', () => {
    const req = { headers: {} } as unknown as Request;
    const res = {
      headersSent: false,
      setHeader: () => {
        throw new Error('socket gone');
      },
    } as unknown as Response;
    const next = vi.fn();
    expect(() =>
      createContextBindingMiddleware()(req, res, next as NextFunction),
    ).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('the context is NOT leaked outside the request: nothing is bound once the callback has returned', () => {
    run('client-req-12345');
    expect(getTraceContext()).toBeUndefined();
  });
});
