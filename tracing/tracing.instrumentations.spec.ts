import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import {
  applyRouteAttribute,
  buildInstrumentations,
  checkEnvFileLeakage,
  isIgnoredPath,
} from './tracing.instrumentations.js';

describe('isIgnoredPath', () => {
  it.each([
    ['/health', true],
    ['/health/ready', true],
    ['/health?probe=1', true],
    ['/metrics', true],
    ['/healthy-eating', false],
    ['/api/health', false],
    [undefined, false],
  ])('%s -> %s', (url, expected) => {
    expect(isIgnoredPath(url, ['/health', '/metrics'])).toBe(expected);
  });
});

describe('applyRouteAttribute', () => {
  it('names the span by route template, not by raw URL', () => {
    const span = { setAttribute: vi.fn(), updateName: vi.fn() };
    applyRouteAttribute(span as never, {
      method: 'GET',
      baseUrl: '/v1',
      route: { path: '/users/:id' },
    });
    expect(span.setAttribute).toHaveBeenCalledWith(
      'http.route',
      '/v1/users/:id',
    );
    expect(span.updateName).toHaveBeenCalledWith('GET /v1/users/:id');
  });

  it('does nothing for unmatched routes and client requests, and never throws', () => {
    const span = { setAttribute: vi.fn(), updateName: vi.fn() };
    applyRouteAttribute(span as never, { method: 'GET' });
    applyRouteAttribute(span as never, undefined);
    applyRouteAttribute(
      {
        setAttribute: () => {
          throw new Error('x');
        },
        updateName: vi.fn(),
      } as never,
      { route: { path: '/a' } },
    );
    expect(span.setAttribute).not.toHaveBeenCalled();
  });
});

describe('buildInstrumentations — driver-bound and coverage report', () => {
  const env = (
    installed: string[],
    loadable: Record<string, unknown> = {},
  ) => ({
    resolve: (id: string) => {
      if (installed.includes(id)) return `/x/${id}`;
      throw new Error('not found');
    },
    load: (id: string) => loadable as Record<string, unknown>,
  });

  it('always includes HTTP and Undici, and nothing else when no drivers are installed', () => {
    const { instrumentations, notices } = buildInstrumentations(
      { ignoredPaths: [] },
      env([]),
    );
    expect(instrumentations).toHaveLength(2);
    expect(notices).toEqual([]);
  });

  it('adds ioredis (requireParentSpan) only when ioredis is installed', () => {
    const ctor = vi.fn(function (this: object) {
      return this;
    });
    const { instrumentations } = buildInstrumentations(
      { ignoredPaths: [] },
      env(['ioredis'], { IORedisInstrumentation: ctor }),
    );
    expect(instrumentations).toHaveLength(3);
    expect(ctor).toHaveBeenCalledWith({ requireParentSpan: true });
  });

  it('reports — not hides — a driver that is installed but not instrumented', () => {
    const { notices } = buildInstrumentations(
      { ignoredPaths: [] },
      env(['mongodb']),
    );
    expect(notices.join('\n')).toContain(
      'mongodb is installed but has no tracing instrumentation',
    );
  });

  it('degrades with a notice when an instrumentation package fails to load', () => {
    const e = {
      resolve: (id: string) =>
        id === 'ioredis'
          ? '/x'
          : (() => {
              throw new Error('nf');
            })(),
      load: () => {
        throw new Error('Cannot find module');
      },
    };
    const { instrumentations, notices } = buildInstrumentations(
      { ignoredPaths: [] },
      e,
    );
    expect(instrumentations).toHaveLength(2);
    expect(notices[0]).toContain('failed to load');
  });
});

describe('checkEnvFileLeakage', () => {
  const dirs: string[] = [];
  const make = (files: Record<string, string>) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'trc-'));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files))
      writeFileSync(path.join(dir, name), content);
    return dir;
  };
  afterAll(() =>
    dirs.forEach((d) => rmSync(d, { recursive: true, force: true })),
  );

  it('flags OTEL_* keys that exist only in a .env file (names only, never values)', () => {
    const dir = make({
      '.env': 'OTEL_SERVICE_NAME=secretvalue\nAPP__NAME=x\n',
    });
    const warnings = checkEnvFileLeakage(dir, {});
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('OTEL_SERVICE_NAME');
    expect(warnings[0]).not.toContain('secretvalue');
  });

  it('stays quiet when the key is really in the process environment (--env-file)', () => {
    const dir = make({ '.env': 'OTEL_SERVICE_NAME=x\n' });
    expect(checkEnvFileLeakage(dir, { OTEL_SERVICE_NAME: 'x' })).toEqual([]);
  });

  it('ignores templates such as .env.example', () => {
    const dir = make({
      '.env.example': 'OTEL_SERVICE_NAME=\n',
      '.env.sample': 'OTEL_X=1\n',
    });
    expect(checkEnvFileLeakage(dir, {})).toEqual([]);
  });

  it('never throws for a missing directory', () => {
    expect(checkEnvFileLeakage('/definitely/not/here', {})).toEqual([]);
  });
});
