import {
  MAX_CLIENT_VERSION_LENGTH,
  MAX_LANGUAGE_RANGES,
  MAX_LOCALE_LENGTH,
  parseAcceptLanguage,
  sanitizeClientVersion,
  sanitizeLocale,
} from './locale.util.js';

describe('sanitizeLocale()', () => {
  it('accepts ordinary BCP-47 tags', () => {
    for (const tag of [
      'en',
      'ar',
      'ar-EG',
      'en-US',
      'zh-Hant-TW',
      'fil',
      'es-419',
    ])
      expect(sanitizeLocale(tag)).toBe(tag);
  });

  it('treats absent, empty and whitespace-only values as absent (so Accept-Language gets its turn)', () => {
    expect(sanitizeLocale(undefined)).toBeUndefined();
    expect(sanitizeLocale('')).toBeUndefined();
    expect(sanitizeLocale('   ')).toBeUndefined();
  });

  it('rejects malformed tags and anything that could smuggle control characters or markup into a log line', () => {
    for (const bad of [
      'e',
      'english-us-extra-long-subtag-x',
      'en_US',
      'en-',
      '-en',
      'en US',
      'en\r\nX-Injected: 1',
      '<script>',
      'en;q=0.5',
      '*',
    ]) {
      expect(sanitizeLocale(bad)).toBeUndefined();
    }
  });

  it('rejects over-long values', () => {
    expect(sanitizeLocale('a'.repeat(MAX_LOCALE_LENGTH + 1))).toBeUndefined();
    expect(sanitizeLocale(`en-${'x'.repeat(8_000)}`)).toBeUndefined();
  });

  it('trims surrounding whitespace', () => {
    expect(sanitizeLocale('  ar-EG ')).toBe('ar-EG');
  });
});

describe('sanitizeClientVersion()', () => {
  it('accepts semver, build numbers and "app/1.2 (build 3)" style strings', () => {
    for (const v of [
      '2.3.1',
      '2.3.1-beta.4+build.7',
      '551',
      'ios/3.4.1 (build 551)',
    ])
      expect(sanitizeClientVersion(v)).toBe(v);
  });

  it('treats empty/absent as absent', () => {
    expect(sanitizeClientVersion(undefined)).toBeUndefined();
    expect(sanitizeClientVersion('')).toBeUndefined();
  });

  it('rejects control characters (CR/LF/NUL) and non-ASCII', () => {
    expect(sanitizeClientVersion('1.0\r\nX: y')).toBeUndefined();
    expect(sanitizeClientVersion('1.0\u0000')).toBeUndefined();
    expect(sanitizeClientVersion('نسخة-1')).toBeUndefined();
  });

  it('rejects over-long values', () => {
    expect(
      sanitizeClientVersion('1'.repeat(MAX_CLIENT_VERSION_LENGTH)),
    ).toBeDefined();
    expect(
      sanitizeClientVersion('1'.repeat(MAX_CLIENT_VERSION_LENGTH + 1)),
    ).toBeUndefined();
  });
});

describe('parseAcceptLanguage() — RFC 7231 §5.3.1', () => {
  it('q=0 means "not acceptable" and is never returned', () => {
    expect(parseAcceptLanguage('en;q=0')).toBeUndefined();
    expect(parseAcceptLanguage('en;q=0.0, fr;q=0.2')).toBe('fr');
    expect(parseAcceptLanguage('en;q=0,ar;q=0')).toBeUndefined();
  });

  it('an EMPTY or malformed q degrades to the default 1 — it must not read as q=0 ("not acceptable")', () => {
    expect(parseAcceptLanguage('ar;q=')).toBe('ar');
    expect(parseAcceptLanguage('ar;q=,en;q=0.5')).toBe('ar');
    expect(parseAcceptLanguage('ar;q=abc')).toBe('ar');
    expect(parseAcceptLanguage('ar;q=2')).toBe('ar'); // out of range
    expect(parseAcceptLanguage('fr;q=0.2,ar;q=')).toBe('ar'); // default 1 beats 0.2
  });

  it('ignores the wildcard and skips empty ranges', () => {
    expect(parseAcceptLanguage('*')).toBeUndefined();
    expect(parseAcceptLanguage('*, ar-EG;q=0.7')).toBe('ar-EG');
    expect(parseAcceptLanguage(',, ,')).toBeUndefined();
  });

  it('keeps header order between equal q values (stable sort)', () => {
    expect(parseAcceptLanguage('fr,de,en')).toBe('fr');
    expect(parseAcceptLanguage('de;q=0.5,fr;q=0.5')).toBe('de');
  });

  it('only inspects the first MAX_LANGUAGE_RANGES ranges (bounded work on a hostile header)', () => {
    const filler = Array.from(
      { length: MAX_LANGUAGE_RANGES },
      (_, i) => `x${i};q=0.1`,
    ).join(',');
    expect(parseAcceptLanguage(`${filler},zz;q=1`)).toBe('x0'); // `zz` sits beyond the cap and is never seen
  });

  it('never throws on garbage', () => {
    for (const junk of [
      ';;;',
      ',,,',
      'en;q',
      'en;q=',
      'en;=1',
      ';q=1',
      'en;q=NaN',
      'en;q=-1',
      'en;q=Infinity',
      '\u0000',
      'a'.repeat(100_000),
    ]) {
      expect(() => parseAcceptLanguage(junk)).not.toThrow();
    }
  });
});
