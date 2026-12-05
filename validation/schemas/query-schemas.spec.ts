/**
 * `queryInt()` hardening — E-V19. (The original coercion behaviour — decimal integers only, bounds, defaults, repeated
 * keys — is pinned by V-02 in `review-regressions.spec.ts`; this file adds what the second review changed.)
 */
import { z } from 'zod';
import { queryBoolean, queryInt } from '../index.js';

describe('queryInt — a misconfigured schema fails at DECLARATION, not on the first request', () => {
  it('a default below min / above max throws when the schema is built (it used to make EVERY request without the parameter a 400)', () => {
    expect(() => queryInt({ min: 1, default: 0 })).toThrow(
      /queryInt: default 0 is below min 1/,
    );
    expect(() => queryInt({ max: 10, default: 11 })).toThrow(
      /queryInt: default 11 is above max 10/,
    );
    expect(() => queryInt({ min: 1, max: 100, default: 20 })).not.toThrow();
    expect(() => queryInt({ min: 0, default: 0 })).not.toThrow(); // the bound itself is fine
  });

  it('min greater than max, a fractional or non-finite bound/default throws', () => {
    expect(() => queryInt({ min: 5, max: 4 })).toThrow(
      /min \(5\) is greater than max \(4\)/,
    );
    expect(() => queryInt({ min: 1.5 })).toThrow(
      /queryInt: min must be a whole number/,
    );
    expect(() => queryInt({ max: Number.POSITIVE_INFINITY })).toThrow(
      /queryInt: max must be a whole number/,
    );
    expect(() => queryInt({ default: 2.5 })).toThrow(
      /queryInt: default must be a whole number/,
    );
    expect(() => queryInt({ default: Number.NaN })).toThrow(/whole number/);
  });

  it('a default a client could never send (more than 15 digits) throws instead of producing a schema that rejects its own default', () => {
    expect(() => queryInt({ default: 1e15 })).toThrow(/more than 15 digits/);
    expect(() => queryInt({ default: -1e15 })).toThrow(/more than 15 digits/);
    expect(() => queryInt({ default: 999_999_999_999_999 })).not.toThrow();
  });

  it('every valid declaration still parses its own default (the invariant the guards protect)', () => {
    for (const o of [
      { default: 0 },
      { default: -5 },
      { min: 1, default: 1 },
      { max: 50, default: 50 },
      { min: 1, max: 100, default: 20 },
    ]) {
      const S = z.object({ n: queryInt(o) });
      expect(S.parse({}).n).toBe(o.default);
    }
  });
});

describe('queryInt — negative zero', () => {
  it("'-0' reaches the handler as 0, not -0 (Object.is(-0, 0) is false; -0 serialises as 0 but divides, sorts and compares differently)", () => {
    const n = queryInt().parse('-0');
    expect(Object.is(n, 0)).toBe(true);
    expect(Object.is(queryInt({ min: 0 }).parse('-0'), 0)).toBe(true);
    expect(queryInt().parse('-5')).toBe(-5);
    expect(queryInt().parse('0')).toBe(0);
  });

  it('behaviour that is part of the published contract is unchanged: leading zeros still parse, a sign other than - is rejected', () => {
    expect(queryInt().parse('007')).toBe(7);
    expect(queryInt().safeParse('+5').success).toBe(false);
    expect(queryInt().safeParse('1000000000000000').success).toBe(false); // 16 digits
    expect(queryInt().parse('999999999999999')).toBe(999_999_999_999_999);
  });
});

describe('queryBoolean — unchanged', () => {
  it('still accepts only true/false and applies its default', () => {
    expect(queryBoolean().parse('true')).toBe(true);
    expect(queryBoolean({ default: false }).parse(undefined)).toBe(false);
    expect(queryBoolean().safeParse('yes').success).toBe(false);
  });
});
