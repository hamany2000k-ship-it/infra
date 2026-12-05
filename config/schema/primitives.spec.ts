import { z } from 'zod';
import {
  booleanSchema,
  csvArray,
  durationSchema,
  mimeSchema,
  numberSchema,
  portSchema,
  secretValueSchema,
} from './primitives.js';

describe('primitives (§7.10)', () => {
  it('portSchema coerces and bounds', () => {
    expect(portSchema.parse('5432')).toBe(5432);
    expect(() => portSchema.parse('0')).toThrow();
    expect(() => portSchema.parse('70000')).toThrow();
    expect(() => portSchema.parse('abc')).toThrow();
  });

  it.each([
    '0x1F90',
    '1e3',
    '0',
    '65536',
    '-1',
    '80.5',
    'http',
    '',
    'Infinity',
    ' ',
  ])(
    'portSchema rejects %j (strict decimal integer 1..65535 — review M3)',
    (v) => {
      expect(portSchema.safeParse(v).success).toBe(false);
    },
  );
  it.each(['1', '8080', '65535', ' 3000 '])('portSchema accepts %j', (v) => {
    expect(portSchema.safeParse(v).success).toBe(true);
  });
  it('portSchema still accepts a real number from a programmatic source', () => {
    expect(portSchema.parse(8080)).toBe(8080);
  });

  it.each([
    '9'.repeat(400) + 's',
    '99999999999999d',
    '999999999999999999h',
    '366d',
  ])('durationSchema rejects absurdly large %j (max 365d — review M3)', (v) => {
    expect(durationSchema.safeParse(v).success).toBe(false);
  });
  it('durationSchema accepts the boundary and 0s ("disabled")', () => {
    expect(durationSchema.parse('365d')).toBe(31_536_000);
    expect(durationSchema.parse('0s')).toBe(0);
  });

  it('durationSchema normalizes to SECONDS', () => {
    expect(durationSchema.parse('900s')).toBe(900);
    expect(durationSchema.parse('30d')).toBe(2_592_000);
    expect(durationSchema.parse('2h')).toBe(7200);
    expect(durationSchema.parse('1500ms')).toBe(1.5);
    expect(durationSchema.parse('5m')).toBe(300);
    expect(() => durationSchema.parse('30')).toThrow();
    expect(() => durationSchema.parse('1w')).toThrow();
    expect(() => durationSchema.parse('-5s')).toThrow();
  });

  it('mimeSchema', () => {
    expect(mimeSchema.parse('image/jpeg')).toBe('image/jpeg');
    expect(mimeSchema.parse('application/vnd.api+json')).toBeTruthy();
    expect(() => mimeSchema.parse('jpeg')).toThrow();
  });

  it('secretValueSchema rejects empty', () => {
    expect(() => secretValueSchema.parse('')).toThrow();
    expect(secretValueSchema.parse('x')).toBe('x');
  });

  it('csvArray splits, trims, validates items; empty string is an empty list', () => {
    const s = csvArray(z.string().url());
    expect(s.parse('http://a.com, http://b.com')).toEqual([
      'http://a.com',
      'http://b.com',
    ]);
    expect(s.parse('')).toEqual([]);
    expect(() => s.parse('http://a.com,,http://b.com')).toThrow(); // stray comma is visible, not swallowed
    expect(() => s.parse('nope')).toThrow();
  });

  it('booleanSchema is strict (no "false" → true trap)', () => {
    expect(booleanSchema.parse('true')).toBe(true);
    expect(booleanSchema.parse('FALSE')).toBe(false);
    expect(booleanSchema.parse('1')).toBe(true);
    expect(booleanSchema.parse('0')).toBe(false);
    expect(() => booleanSchema.parse('yes')).toThrow();
    expect(() => booleanSchema.parse('')).toThrow();
  });

  it.each([
    'Infinity',
    '-Infinity',
    'NaN',
    '0x10',
    '1e3',
    'abc',
    '',
    ' ',
    '1,5',
  ])('numberSchema rejects %j (review M3)', (v) => {
    expect(numberSchema.safeParse(v).success).toBe(false);
  });
  it.each(['0', '42', '-1.5', ' 7 ', '.5', '3.'])(
    'numberSchema accepts %j',
    (v) => {
      expect(numberSchema.safeParse(v).success).toBe(true);
    },
  );

  it('numberSchema: empty string is NOT 0', () => {
    expect(numberSchema.parse('42')).toBe(42);
    expect(numberSchema.parse('1.5')).toBe(1.5);
    expect(() => numberSchema.parse('')).toThrow();
    expect(() => numberSchema.parse('abc')).toThrow();
  });
});
