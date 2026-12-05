/**
 * Review-driven Config regressions: malformed paths (CFG-02), strict unknown variables
 * (C-01) and the tracing-owned variable allowance.
 */
import { vi, type MockInstance } from 'vitest';
import { ConfigPathError, ConfigValidationError } from './config.port.js';
import { boot, fakeSource, silenceStderr } from './testing/test-utils.js';

let stderr: MockInstance;
beforeEach(() => {
  stderr = silenceStderr();
});
afterEach(() => {
  stderr.mockRestore();
  vi.restoreAllMocks();
});

describe('malformed paths (CFG-02)', () => {
  it.each(['', '.x', 'x.', 'a..b', '..'])(
    'get(%j) throws ConfigPathError, not a misleading "never registered"',
    async (path) => {
      const { config } = await boot();
      expect(() => config.get(path)).toThrow(ConfigPathError);
      expect(() => config.get(path, 'default')).toThrow(ConfigPathError);
    },
  );

  it('the message shows the malformed path and the expected shape', async () => {
    const { config } = await boot();
    expect(() => config.get('a..b')).toThrow(/"a\.\.b".*namespace\.key/s);
  });

  it('has() still never throws', async () => {
    const { config } = await boot();
    expect(config.has('a..b')).toBe(false);
    expect(config.has('')).toBe(false);
  });
});

describe('strictUnknown (C-01)', () => {
  const PROD = {
    NODE_ENV: 'production',
    APP__NAME: 'a',
    APP__FRONTEND_URL: 'https://a.example.com',
  };

  it('production: a typo in a NAMESPACE__KEY variable fails the boot, naming the variable', async () => {
    const env = fakeSource('environment', 'process.env', {
      ...PROD,
      APP__PROT: '8080', // typo of APP__PORT: the port would silently stay 3000
    });
    const err = (await boot({}, { sources: [env] }).catch(
      (e) => e,
    )) as ConfigValidationError;
    expect(err).toBeInstanceOf(ConfigValidationError);
    expect(err.errors.join('\n')).toContain('APP__PROT: unknown variable');
  });

  it('production: a word-boundary typo gets an exact did-you-mean (same letters, underscores aside)', async () => {
    const env = fakeSource('environment', 'process.env', {
      ...PROD,
      APP__INSTANCEID: 'pod-1', // the real name is APP__INSTANCE_ID
    });
    const err = (await boot({}, { sources: [env] }).catch(
      (e) => e,
    )) as ConfigValidationError;
    expect(err).toBeInstanceOf(ConfigValidationError);
    expect(err.errors.join('\n')).toContain('did you mean APP__INSTANCE_ID');
  });

  it('production: the legacyEnvVars allow-list still works', async () => {
    const env = fakeSource('environment', 'process.env', {
      ...PROD,
      VENDOR__SETTING: 'x',
    });
    const { notices } = await boot(
      {},
      { sources: [env], legacyEnvVars: ['VENDOR__SETTING'] },
    );
    expect(notices.filter((n) => n.code === 'unknown-var')).toEqual([]);
  });

  it('production: strictUnknown:false downgrades back to a warning', async () => {
    const env = fakeSource('environment', 'process.env', {
      ...PROD,
      APP__PROT: '8080',
    });
    const { notices } = await boot(
      {},
      { sources: [env], strictUnknown: false },
    );
    expect(
      notices.some(
        (n) => n.code === 'unknown-var' && n.message.includes('APP__PROT'),
      ),
    ).toBe(true);
  });

  it('test/development: still only a warning by default', async () => {
    const { notices } = await boot({ APP__PROT: '8080' });
    expect(
      notices.some(
        (n) => n.code === 'unknown-var' && n.message.includes('APP__PROT'),
      ),
    ).toBe(true);
  });

  it('production: plain leftovers (no `__` marker) in a committed file stay warnings', async () => {
    const env = fakeSource('environment', 'process.env', PROD);
    const file = fakeSource('dotenv', 'committed-file', { OLD_THING: 'y' });
    const { notices } = await boot({}, { sources: [file, env] });
    expect(
      notices.some(
        (n) => n.code === 'unknown-var' && n.message.includes('OLD_THING'),
      ),
    ).toBe(true);
  });

  it('OTEL_* / TRACING_* variables belong to Tracing and are never reported as unused', async () => {
    const file = fakeSource('dotenv', 'committed-file', {
      OTEL_SERVICE_NAME: 'a',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
      TRACING_IGNORE_PATHS: '/health',
    });
    const { notices } = await boot(
      {},
      {
        sources: [
          file,
          fakeSource('environment', 'process.env', {
            NODE_ENV: 'test',
            APP__NAME: 'a',
            APP__FRONTEND_URL: 'http://localhost:5173',
          }),
        ],
      },
    );
    expect(notices.filter((n) => n.code === 'unknown-var')).toEqual([]);
  });
});
