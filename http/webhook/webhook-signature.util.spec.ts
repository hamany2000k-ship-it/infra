import {
  hmacSha256Hex,
  isTimestampWithinTolerance,
  safeEqualHex,
} from './webhook-signature.util.js';

describe('hmacSha256Hex()', () => {
  it('matches the RFC 4231 test case 2 vector', () => {
    expect(hmacSha256Hex('Jefe', 'what do ya want for nothing?')).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
  });

  it('concatenates parts exactly (timestamp + "." + body) — same as signing the joined string', () => {
    const body = Buffer.from('{"id":1}');
    expect(hmacSha256Hex('s3cret', '1700000000', '.', body)).toBe(
      hmacSha256Hex('s3cret', `1700000000.${body.toString()}`),
    );
  });
});

describe('safeEqualHex()', () => {
  const sig = hmacSha256Hex('k', 'm');
  it('is true for equal values, case-insensitively', () => {
    expect(safeEqualHex(sig, sig)).toBe(true);
    expect(safeEqualHex(sig, sig.toUpperCase())).toBe(true);
  });
  it('is false for different values of the same length', () => {
    expect(
      safeEqualHex(sig, `${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}`),
    ).toBe(false);
  });
  it('is false (never throws) for length mismatch, empty, odd-length and non-hex input', () => {
    for (const bad of ['', 'abc', 'zz'.repeat(32), sig.slice(2), `${sig}00`]) {
      expect(() => safeEqualHex(sig, bad)).not.toThrow();
      expect(safeEqualHex(sig, bad)).toBe(false);
    }
  });
});

describe('isTimestampWithinTolerance()', () => {
  const nowMs = 1_700_000_000_000;
  it('accepts timestamps inside the window, in both directions', () => {
    expect(isTimestampWithinTolerance(1_700_000_000, 300, nowMs)).toBe(true);
    expect(isTimestampWithinTolerance(1_700_000_000 - 299, 300, nowMs)).toBe(
      true,
    );
    expect(isTimestampWithinTolerance(1_700_000_000 + 299, 300, nowMs)).toBe(
      true,
    );
  });
  it('rejects stale and far-future timestamps', () => {
    expect(isTimestampWithinTolerance(1_700_000_000 - 301, 300, nowMs)).toBe(
      false,
    );
    expect(isTimestampWithinTolerance(1_700_000_000 + 301, 300, nowMs)).toBe(
      false,
    );
  });
  it('rejects NaN/Infinity', () => {
    expect(isTimestampWithinTolerance(Number.NaN, 300, nowMs)).toBe(false);
    expect(
      isTimestampWithinTolerance(Number.POSITIVE_INFINITY, 300, nowMs),
    ).toBe(false);
  });
});
