import { API_DEPRECATION_HEADERS, buildCorsOptions } from './cors.config.js';
import type { HttpConfig } from './http.schema.js';

const base = (over: Partial<HttpConfig['cors']> = {}): HttpConfig =>
  ({
    cors: {
      origins: ['https://app.example.com'],
      credentials: false,
      maxAgeSeconds: 7200,
      ...over,
    },
  }) as unknown as HttpConfig;

describe('buildCorsOptions()', () => {
  it('passes an explicit origin list through unchanged', () => {
    expect(
      buildCorsOptions(
        base({ origins: ['https://a.example.com', 'https://b.example.com'] }),
      ).origin,
    ).toEqual(['https://a.example.com', 'https://b.example.com']);
  });

  it("a '*' entry becomes the literal string '*' (not `true`, which would reflect the request Origin)", () => {
    expect(buildCorsOptions(base({ origins: ['*'] })).origin).toBe('*');
  });

  it('forwards credentials', () => {
    expect(buildCorsOptions(base({ credentials: true })).credentials).toBe(
      true,
    );
    expect(buildCorsOptions(base()).credentials).toBe(false);
  });

  it("exposes Tracing's correlation header and Retry-After so browser code can read them", () => {
    expect(buildCorsOptions(base()).exposedHeaders).toEqual(
      expect.arrayContaining(['x-correlation-id', 'retry-after']),
    );
  });

  it('also exposes the API deprecation headers (deprecation, sunset, link) — the full list, pinned', () => {
    expect(buildCorsOptions(base()).exposedHeaders).toEqual([
      'x-correlation-id',
      'retry-after',
      'deprecation',
      'sunset',
      'link',
    ]);
    expect([...API_DEPRECATION_HEADERS]).toEqual([
      'deprecation',
      'sunset',
      'link',
    ]);
  });

  it('caches preflights for maxAgeSeconds', () => {
    expect(buildCorsOptions(base({ maxAgeSeconds: 600 })).maxAge).toBe(600);
  });

  it('leaves allowedHeaders unset so the cors package reflects Access-Control-Request-Headers', () => {
    expect('allowedHeaders' in buildCorsOptions(base())).toBe(false);
  });
});
