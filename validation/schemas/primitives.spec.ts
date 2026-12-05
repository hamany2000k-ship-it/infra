import { vi } from 'vitest';
/**
 * `boundedArray()`, `isoDate()`, `isoDateTime()`, `text()` — E-V15, E-V16, E-V17.
 *
 * Every "rejected" row below is an input the OBVIOUS Zod spelling (`z.array().max()`, `z.coerce.date()`, `z.string()`)
 * ACCEPTS or handles badly — each one was reproduced before the primitive existed.
 */
import { z } from 'zod';
import { boundedArray, isoDate, isoDateTime, text } from '../index.js';

const issuesOf = (
  r: z.ZodSafeParseResult<unknown>,
): Array<{ path: string; code: string }> =>
  r.success
    ? []
    : r.error.issues.map((i: z.core.$ZodIssue) => ({
        path: i.path.join('.'),
        code: i.code,
      }));

describe('boundedArray(item, max)', () => {
  const Item = z.object({ id: z.string().uuid(), qty: z.number().int() });
  const good = { id: '3f2b5702-7f4a-4a2e-9c1b-0d2f0d5a1111', qty: 1 };

  it('inside the limit it is z.array(item): same output, same issue paths and codes', () => {
    const bounded = boundedArray(Item, 5);
    const plain = z.array(Item).max(5);
    for (const input of [
      [],
      [good],
      [good, good, good],
      [good, { id: 'x', qty: 'y' }],
      [{}],
      ['not-an-object'],
    ]) {
      expect(issuesOf(bounded.safeParse(input))).toEqual(
        issuesOf(plain.safeParse(input)),
      );
      if (plain.safeParse(input).success)
        expect(bounded.parse(input)).toEqual(plain.parse(input));
    }
  });

  it("applies element defaults and transforms (the output is the element schema's output)", () => {
    const S = boundedArray(
      z.object({ a: z.string().default('x'), n: z.string().transform(Number) }),
      3,
    );
    expect(S.parse([{ n: '4' }])).toEqual([{ a: 'x', n: 4 }]);
  });

  it('an array over the limit is ONE too_big issue, whatever the elements look like', () => {
    expect(issuesOf(boundedArray(Item, 2).safeParse([{}, {}, {}]))).toEqual([
      { path: '', code: 'too_big' },
    ]);
    expect(issuesOf(boundedArray(Item, 2).safeParse([1, 'x', null]))).toEqual([
      { path: '', code: 'too_big' },
    ]);
  });

  it('an array over the limit never runs the element schema — not once (the whole point: no CPU spent on a body that is already rejected)', () => {
    const examined = vi.fn();
    const Spy = z.unknown().superRefine(() => {
      examined();
    });
    const S = boundedArray(Spy, 3);
    expect(S.safeParse([1, 2, 3, 4]).success).toBe(false);
    expect(examined).not.toHaveBeenCalled();
    expect(S.safeParse([1, 2, 3]).success).toBe(true);
    expect(examined).toHaveBeenCalledTimes(3); // …and inside the limit every element IS examined
  });

  it('a non-array is an invalid_type on the array itself', () => {
    expect(issuesOf(boundedArray(Item, 2).safeParse('a'))).toEqual([
      { path: '', code: 'invalid_type' },
    ]);
    expect(issuesOf(boundedArray(Item, 2).safeParse(null))).toEqual([
      { path: '', code: 'invalid_type' },
    ]);
    expect(issuesOf(boundedArray(Item, 2).safeParse({}))).toEqual([
      { path: '', code: 'invalid_type' },
    ]);
    // Zod 4 runs a size check on ANY value that has a `.length`, so a LONG string is invalid_type first and too_big second.
    expect(
      issuesOf(boundedArray(Item, 2).safeParse('nope')).map((i) => i.code),
    ).toEqual(['invalid_type', 'too_big']);
  });

  it('works nested, optional and with a default, and reports the path of the field', () => {
    const S = z.object({
      items: boundedArray(z.string(), 2),
      maybe: boundedArray(z.number(), 2).optional(),
      tags: boundedArray(z.string(), 2).default([]),
    });
    expect(S.parse({ items: ['a'] })).toEqual({ items: ['a'], tags: [] });
    expect(issuesOf(S.safeParse({ items: ['a', 'b', 'c'] }))).toEqual([
      { path: 'items', code: 'too_big' },
    ]);
    expect(issuesOf(S.safeParse({ items: [], maybe: [1, 2, 3] }))).toEqual([
      { path: 'maybe', code: 'too_big' },
    ]);
  });

  it('max 0 accepts only the empty array', () => {
    expect(boundedArray(z.string(), 0).parse([])).toEqual([]);
    expect(boundedArray(z.string(), 0).safeParse(['a']).success).toBe(false);
  });

  it('a nonsensical max fails at DECLARATION (module load), not on the first request', () => {
    expect(() => boundedArray(z.string(), -1)).toThrow(
      /boundedArray: max must be a whole number >= 0/,
    );
    expect(() => boundedArray(z.string(), 1.5)).toThrow(/whole number/);
    expect(() => boundedArray(z.string(), Number.NaN)).toThrow(/whole number/);
  });

  it('keeps element types for z.infer AND z.input (a bare .pipe() would type the input as unknown[])', () => {
    const S = z.object({
      items: boundedArray(
        z.object({
          n: z.string().transform(Number),
          d: z.string().default('x'),
        }),
        2,
      ),
    });
    const out: z.infer<typeof S> = { items: [{ n: 1, d: 'y' }] };
    const inp: z.input<typeof S> = { items: [{ n: '1' }] };
    // @ts-expect-error the OUTPUT element's n is a number
    const badOut: z.infer<typeof S> = { items: [{ n: '1', d: 'y' }] };
    // @ts-expect-error the INPUT element's n is a string
    const badIn: z.input<typeof S> = { items: [{ n: 1 }] };
    expect([out, inp, badOut, badIn]).toHaveLength(4);
  });
});

describe('isoDateTime()', () => {
  const ok = (v: unknown) => {
    const r = isoDateTime().safeParse(v);
    return r.success ? r.data.toISOString() : 'REJECTED';
  };

  it.each([
    ['2026-10-25T10:00:00Z', '2026-10-25T10:00:00.000Z'],
    ['2026-10-25T10:00:00.123Z', '2026-10-25T10:00:00.123Z'],
    ['2026-10-25T10:00:00+02:00', '2026-10-25T08:00:00.000Z'],
    ['2026-10-25T10:00:00-05:30', '2026-10-25T15:30:00.000Z'],
    ['2024-02-29T12:00:00Z', '2024-02-29T12:00:00.000Z'], // a real leap day
    ['2026-10-25T10:00:00.123456Z', '2026-10-25T10:00:00.123Z'], // Python's isoformat(): sub-millisecond digits are accepted and truncated
    ['2026-10-25T10:00:00.123456789+02:00', '2026-10-25T08:00:00.123Z'], // ….NET / Postgres precision too
    ['1900-01-01T00:00:00Z', '1900-01-01T00:00:00.000Z'], // the first allowed year
    ['2200-12-31T23:59:59Z', '2200-12-31T23:59:59.000Z'], // the last allowed year
  ])('accepts %s', (input, expected) => {
    expect(ok(input)).toBe(expected);
  });

  it.each<[unknown, string]>([
    [null, 'null — z.coerce.date() made it 1970-01-01'],
    [true, 'true — z.coerce.date() made it 1970-01-01T00:00:00.001Z'],
    [0, '0 — epoch'],
    [1e20, 'a number'],
    ['1', '"1" — z.coerce.date() made it 2001-01-01'],
    ['', 'empty string'],
    ['garbage', 'garbage'],
    ['Oct 25 2026', 'a human date z.coerce.date() accepted'],
    ['2026-10-25', 'date only (use isoDate())'],
    [
      '2026-10-25T10:00:00',
      'a time with NO zone — it would be read in the SERVER time zone',
    ],
    [
      '2026-02-31T10:00:00Z',
      'a day that does not exist — z.coerce.date() rolled it over to March 3',
    ],
    ['2025-02-29T10:00:00Z', 'a leap day in a non-leap year'],
    ['2026-13-01T00:00:00Z', 'month 13'],
    ['2026-10-25T24:00:00Z', 'hour 24'],
    [' 2026-10-25T10:00:00Z', 'leading space'],
    ['2026-10-25T10:00:00z', 'lowercase zone'],
    ['2026-10-25T10:00:00+02', 'offset without minutes'],
    ['2026-10-25T10:00:00+0200', 'offset without a colon'],
    [
      '2026-10-25T10:00Z',
      'no seconds — Zod 4 requires them (Zod 3 did too; a client sending HH:MM must add :00)',
    ],
    [
      '0000-01-01T00:00:00Z',
      'year 0 — PostgreSQL has none (a 500 at the INSERT)',
    ],
    ['1899-12-31T23:59:59Z', 'a year before the allowed window'],
    ['2201-01-01T00:00:00Z', 'a year after the allowed window'],
    ['9999-12-31T23:59:59Z', 'year 9999 — a typo, not a timestamp'],
    [
      '2026-10-25T10:00:00Z'.padEnd(100, '0'),
      'longer than any real timestamp (bounded to 64 characters)',
    ],
    [[], 'an array'],
    [{}, 'an object'],
  ])('rejects %p (%s)', (input) => {
    expect(ok(input)).toBe('REJECTED');
  });

  it('rejects with ONE issue on the field (a clean 400 detail), not a cascade', () => {
    expect(
      issuesOf(isoDateTime().safeParse('2026-02-31T10:00:00Z')),
    ).toHaveLength(1);
    expect(issuesOf(isoDateTime().safeParse(null))).toEqual([
      { path: '', code: 'invalid_type' },
    ]);
  });

  it('the year window is configurable, and a nonsensical one fails at DECLARATION', () => {
    const born = isoDateTime({ minYear: 1950, maxYear: 2010 });
    expect(born.safeParse('1949-12-31T23:59:59Z').success).toBe(false);
    expect(born.safeParse('1950-01-01T00:00:00Z').success).toBe(true);
    expect(born.safeParse('2011-01-01T00:00:00Z').success).toBe(false);
    expect(() => isoDateTime({ minYear: 2010, maxYear: 1950 })).toThrow(
      /minYear \(2010\) is greater than maxYear \(1950\)/,
    );
    expect(() => isoDateTime({ minYear: 0 })).toThrow(/whole number/);
    expect(() => isoDateTime({ maxYear: 1.5 })).toThrow(/whole number/);
  });

  it('the year is judged on the INSTANT (UTC), so an offset cannot smuggle a date across the boundary', () => {
    expect(isoDateTime().safeParse('1900-01-01T00:30:00+01:00').success).toBe(
      false,
    ); // = 1899-12-31T23:30:00Z
    expect(isoDateTime().safeParse('2200-12-31T23:30:00-01:00').success).toBe(
      false,
    ); // = 2201-01-01T00:30:00Z
  });

  it('reads no clock: the same input gives the same Date forever', () => {
    const a = isoDateTime().parse('2026-10-25T10:00:00Z');
    const b = isoDateTime().parse('2026-10-25T10:00:00Z');
    expect(a.getTime()).toBe(b.getTime());
    expect(a.getTime()).toBe(Date.UTC(2026, 9, 25, 10));
  });
});

describe('isoDate()', () => {
  const ok = (v: unknown) => {
    const r = isoDate().safeParse(v);
    return r.success ? r.data.toISOString() : 'REJECTED';
  };

  it.each([
    ['2026-10-25', '2026-10-25T00:00:00.000Z'],
    ['2024-02-29', '2024-02-29T00:00:00.000Z'],
    ['1900-01-01', '1900-01-01T00:00:00.000Z'], // the first allowed year
    ['2200-12-31', '2200-12-31T00:00:00.000Z'], // the last allowed year
  ])('accepts %s as UTC midnight', (input, expected) => {
    expect(ok(input)).toBe(expected);
  });

  it.each([
    null,
    5,
    true,
    '',
    'garbage',
    '2026-2-3',
    '2026-1-05',
    '2026-13-01',
    '2026-00-10',
    '2026-10-00',
    '2026-02-31',
    '2025-02-29',
    '2026-04-31',
    '2026-10-25 ',
    ' 2026-10-25',
    '2026-10-25T10:00:00Z',
    '26-10-25',
    '2026/10/25',
    '20261025',
    '0000-01-01', // year 0 — PostgreSQL has none
    '1899-12-31',
    '2201-01-01',
    '9999-12-31', // outside the default 1900–2200 window
    '1900-02-29', // 1900 was NOT a leap year
  ])('rejects %p', (input) => {
    expect(ok(input)).toBe('REJECTED');
  });

  it('the year window is configurable (a birth date), and a nonsensical one fails at DECLARATION', () => {
    const born = isoDate({ minYear: 1920, maxYear: 2026 });
    expect(born.safeParse('1919-12-31').success).toBe(false);
    expect(born.safeParse('1920-01-01').success).toBe(true);
    expect(born.safeParse('2026-12-31').success).toBe(true);
    expect(born.safeParse('2027-01-01').success).toBe(false);
    expect(issuesOf(born.safeParse('1919-12-31'))).toEqual([
      { path: '', code: 'custom' },
    ]);
    expect(() => isoDate({ minYear: 2000, maxYear: 1999 })).toThrow(
      /minYear \(2000\) is greater than maxYear \(1999\)/,
    );
    expect(() => isoDate({ minYear: 0 })).toThrow(/whole number/);
    expect(() => isoDate({ maxYear: Number.NaN })).toThrow(/whole number/);
  });

  it('a malformed string is ONE issue (the calendar check does not run after the format check failed)', () => {
    expect(issuesOf(isoDate().safeParse('2026-2-3'))).toEqual([
      { path: '', code: 'invalid_format' },
    ]);
    expect(issuesOf(isoDate().safeParse('2026-02-31'))).toEqual([
      { path: '', code: 'custom' },
    ]);
  });
});

describe('text({ max })', () => {
  it('accepts ordinary text — including Arabic, emoji and surrogate pairs — and returns it byte-for-byte (never trimmed or normalised)', () => {
    const S = text({ max: 100 });
    for (const v of [
      'Dr. Amal',
      '  padded  ',
      'د. أمل',
      'تنظيف الأسنان',
      '🙂 ok',
      'e\u0301 (decomposed)',
      '',
    ])
      expect(S.parse(v)).toBe(v);
  });

  it.each([
    'a\u0000b',
    'a\u0001b',
    'a\u0007b',
    'a\u001Fb',
    'a\u007Fb',
    'line1\nline2',
    'line1\rline2',
    'tab\there',
    'a\u000Bb',
    'a\u000Cb',
  ])('single-line (default) rejects %j', (v) => {
    expect(text({ max: 100 }).safeParse(v).success).toBe(false);
  });

  it('multiline: true keeps TAB, LF and CR — and still rejects NUL, DEL and every other control', () => {
    const S = text({ max: 100, multiline: true });
    expect(S.parse('line1\nline2\r\n\tindented')).toBe(
      'line1\nline2\r\n\tindented',
    );
    for (const v of [
      'a\u0000b',
      'a\u007Fb',
      'a\u0001b',
      'a\u000Bb',
      'a\u000Cb',
      'a\u001Fb',
    ])
      expect(S.safeParse(v).success).toBe(false);
  });

  it('enforces max and min (and a too-long string carrying a control character reports both — each its own code)', () => {
    expect(text({ max: 3 }).safeParse('abc').success).toBe(true);
    expect(text({ max: 3 }).safeParse('abcd').success).toBe(false);
    expect(text({ max: 3, min: 2 }).safeParse('a').success).toBe(false);
    expect(
      issuesOf(text({ max: 3 }).safeParse('ab\u0000cd'))
        .map((i) => i.code)
        .sort(),
    ).toEqual(['invalid_format', 'too_big']);
  });

  it.each(['a\u0080b', 'a\u0085b', 'a\u009Fb', 'a\u2028b', 'a\u2029b'])(
    'rejects the C1 control / Unicode line separator %j — in single-line AND multiline text',
    (v) => {
      expect(text({ max: 100 }).safeParse(v).success).toBe(false);
      expect(text({ max: 100, multiline: true }).safeParse(v).success).toBe(
        false,
      );
    },
  );

  it.each(['a\uD800b', 'a\uDC00b', '\uD83D', 'a\uDE42'])(
    'rejects a lone UTF-16 surrogate %j (invalid Unicode — it breaks UTF-8 encoders downstream)',
    (v) => {
      expect(text({ max: 100 }).safeParse(v).success).toBe(false);
      expect(
        text({ max: 100, allowFormatCharacters: true }).safeParse(v).success,
      ).toBe(false); // never opt-in-able
    },
  );

  it('accepts a VALID surrogate pair (an emoji is two UTF-16 units but one character)', () => {
    expect(text({ max: 100 }).parse('🙂🦷')).toBe('🙂🦷');
  });

  it.each([
    ['ZERO WIDTH SPACE', 'a\u200Bb'],
    ['WORD JOINER', 'a\u2060b'],
    ['INVISIBLE TIMES', 'a\u2062b'],
    ['BOM / ZERO WIDTH NO-BREAK SPACE', '\uFEFFa'],
    ['LEFT-TO-RIGHT EMBEDDING', 'a\u202Ab'],
    ['RIGHT-TO-LEFT OVERRIDE (Trojan Source)', 'a\u202Eb'],
    ['POP DIRECTIONAL FORMATTING', 'a\u202Cb'],
    ['LEFT-TO-RIGHT ISOLATE', 'a\u2066b'],
    ['POP DIRECTIONAL ISOLATE', 'a\u2069b'],
  ])(
    'rejects the display-spoofing character %s by default — and accepts it only with allowFormatCharacters: true',
    (_name, v) => {
      expect(text({ max: 100 }).safeParse(v).success).toBe(false);
      expect(text({ max: 100, multiline: true }).safeParse(v).success).toBe(
        false,
      );
      expect(text({ max: 100, allowFormatCharacters: true }).parse(v)).toBe(v);
    },
  );

  it.each([
    [
      'ZERO WIDTH JOINER in an emoji sequence (health worker)',
      '👩\u200D⚕\uFE0F',
    ],
    ['ZERO WIDTH NON-JOINER in Persian', 'می\u200Cخواهم'],
    ['RIGHT-TO-LEFT MARK after Arabic before digits', 'رقم\u200F 123'],
    ['LEFT-TO-RIGHT MARK', 'abc\u200E'],
    ['ARABIC LETTER MARK', 'ب\u061Cج'],
  ])('keeps the legitimate format character: %s', (_name, v) => {
    expect(text({ max: 100 }).parse(v)).toBe(v);
  });

  it('max is required and validated at DECLARATION', () => {
    expect(() => text({ max: 0 })).toThrow(
      /text: max must be a whole number >= 1/,
    );
    expect(() => text({ max: 2.5 })).toThrow(/whole number/);
    expect(() => text({ max: 5, min: 6 })).toThrow(
      /min \(6\) is greater than max \(5\)/,
    );
    expect(() => text({ max: 5, min: -1 })).toThrow(/whole number/);
    // @ts-expect-error `max` is required by the type — an unbounded text() does not exist
    expect(() => text({})).toThrow();
  });

  it('a 1 MB string is rejected on length without scanning for anything else being a problem (still linear and fast)', () => {
    const big = 'x'.repeat(1_000_000);
    const t = process.hrtime.bigint();
    expect(text({ max: 100 }).safeParse(big).success).toBe(false);
    expect(Number(process.hrtime.bigint() - t) / 1e6).toBeLessThan(200); // generous: it is ~1 ms; this only guards against a quadratic regex
  });
});
