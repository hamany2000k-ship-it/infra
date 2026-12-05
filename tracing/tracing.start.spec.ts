import { vi } from 'vitest';
import type { SpanExporter } from '@opentelemetry/sdk-trace';
import { TracingObservation } from './tracing.health.js';
import { startTracing, type StartableSdk } from './tracing.start.js';
import type { TracingRuntime } from './tracing.state.js';

const fakeExporter = (): SpanExporter => ({
  export: (_s, cb) => cb({ code: 0 }),
  shutdown: () => Promise.resolve(),
});
const freshRuntime = (): TracingRuntime => ({
  sdk: undefined,
  shutdownTimeoutMs: 5_000,
  loaderHookRegistered: false,
});
const ENV = {
  OTEL_SERVICE_NAME: 'svc',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
};

function run(
  env: Record<string, string | undefined>,
  extra: Parameters<typeof startTracing>[0] = {},
) {
  const observation = new TracingObservation();
  const runtime = freshRuntime();
  const stderr: string[] = [];
  startTracing({
    env,
    cwd: '/nonexistent-dir-for-tests',
    observation,
    runtime,
    writeStderr: (l) => stderr.push(l),
    createExporter: fakeExporter,
    ...extra,
  });
  return { observation, runtime, stderr: stderr.join('') };
}

describe('startTracing', () => {
  it('marks tracing disabled and starts nothing when OTEL_SDK_DISABLED=true', () => {
    const createSdk = vi.fn();
    const { observation, runtime } = run(
      { OTEL_SDK_DISABLED: 'true' },
      { createSdk },
    );
    expect(createSdk).not.toHaveBeenCalled();
    expect(runtime.sdk).toBeUndefined();
    expect(observation.getHealth()).toMatchObject({
      enabled: false,
      sdkInitialized: false,
    });
  });

  it('a missing variable is LOUD: health says misconfigured and stderr says why', () => {
    const { observation, stderr } = run({
      NODE_ENV: 'production',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318',
    });
    expect(observation.getHealth().message).toBe(
      'misconfigured: OTEL_SERVICE_NAME not set',
    );
    expect(stderr).toContain('NOT ACTIVE');
  });

  it('starts the SDK once, records it, applies the bounded shutdown timeout', () => {
    const sdk: StartableSdk = {
      start: vi.fn(),
      shutdown: () => Promise.resolve(),
    };
    const { observation, runtime } = run(
      { ...ENV, TRACING_SHUTDOWN_TIMEOUT_MS: '1234' },
      { createSdk: () => sdk },
    );
    expect(sdk.start).toHaveBeenCalledTimes(1);
    expect(runtime.sdk).toBe(sdk);
    expect(runtime.shutdownTimeoutMs).toBe(1234);
    expect(observation.getHealth()).toMatchObject({
      enabled: true,
      sdkInitialized: true,
    });
  });

  it('NEVER throws when SDK construction fails — the app boots untraced', () => {
    const { observation, runtime, stderr } = run(ENV, {
      createSdk: () => {
        throw new Error('boom');
      },
    });
    expect(runtime.sdk).toBeUndefined();
    expect(observation.getHealth()).toMatchObject({ sdkInitialized: false });
    expect(observation.getHealth().message).toContain('init failed: boom');
    expect(stderr).toContain('continuing without tracing');
  });

  it('NEVER throws when the exporter package cannot be loaded', () => {
    const { observation } = run(ENV, {
      createExporter: () => {
        throw new Error(
          "Cannot find module '@opentelemetry/exporter-trace-otlp-grpc'",
        );
      },
    });
    expect(observation.getHealth().message).toContain('init failed');
  });

  it('warns (health + stderr) when the ESM loader hook is not registered', () => {
    const sdk: StartableSdk = {
      start: () => undefined,
      shutdown: () => Promise.resolve(),
    };
    const { observation, stderr } = run(ENV, { createSdk: () => sdk });
    expect(observation.getHealth().message).toContain(
      'ESM loader hook not registered',
    );
    expect(stderr).toContain('tracing.register.js');
  });

  it('prints only the endpoint HOST, never credentials or path', () => {
    const sdk: StartableSdk = {
      start: () => undefined,
      shutdown: () => Promise.resolve(),
    };
    const { stderr } = run(
      {
        ...ENV,
        OTEL_EXPORTER_OTLP_ENDPOINT:
          'https://user:secret@collector.example:4318/private?token=abc',
      },
      { createSdk: () => sdk },
    );
    expect(stderr).toContain('endpoint=collector.example:4318');
    expect(stderr).not.toContain('secret');
    expect(stderr).not.toContain('token=abc');
  });

  it('stays silent under NODE_ENV=test', () => {
    const { stderr } = run({ NODE_ENV: 'test' });
    expect(stderr).toBe('');
  });
});
