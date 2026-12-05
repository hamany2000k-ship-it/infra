import {
  DEFAULT_BATCH,
  parseResourceAttributes,
  readTracingEnv,
} from './tracing.config.js';

const base = {
  OTEL_SERVICE_NAME: 'svc',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
};
const ready = (env: Record<string, string | undefined>) => {
  const r = readTracingEnv(env);
  if (r.status !== 'ready')
    throw new Error(`expected ready, got ${JSON.stringify(r)}`);
  return r;
};

describe('readTracingEnv', () => {
  it('is disabled by the single kill switch, regardless of anything else', () => {
    expect(readTracingEnv({ OTEL_SDK_DISABLED: 'true' })).toEqual({
      status: 'disabled',
    });
  });

  it.each([
    [
      { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' },
      'OTEL_SERVICE_NAME not set',
    ],
    [{ OTEL_SERVICE_NAME: 'svc' }, 'OTEL_EXPORTER_OTLP_ENDPOINT not set'],
    [{ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: 'not a url' }, 'not a valid URL'],
    [
      { ...base, OTEL_EXPORTER_OTLP_ENDPOINT: 'ftp://c:21' },
      'http:// or https://',
    ],
    [
      { ...base, OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json' },
      'unsupported OTEL_EXPORTER_OTLP_PROTOCOL',
    ],
  ])('reports misconfigured (never silently off) for %j', (env, fragment) => {
    const r = readTracingEnv(env);
    expect(r.status).toBe('misconfigured');
    expect((r as { detail: string }).detail).toContain(fragment);
  });

  it('appends /v1/traces for http/protobuf but leaves gRPC endpoints alone', () => {
    expect(ready(base).settings.tracesUrl).toBe(
      'http://collector:4318/v1/traces',
    );
    expect(
      ready({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318///' })
        .settings.tracesUrl,
    ).toBe('http://c:4318/v1/traces');
    expect(
      ready({
        ...base,
        OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4317',
      }).settings.tracesUrl,
    ).toBe('http://c:4317');
  });

  it('uses OTEL_EXPORTER_OTLP_TRACES_ENDPOINT verbatim when present', () => {
    const r = ready({
      ...base,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://t.example/custom',
    });
    expect(r.settings.tracesUrl).toBe('https://t.example/custom');
  });

  describe('sampling ratio', () => {
    it('defaults to 0.1 in production and 1.0 elsewhere', () => {
      expect(
        ready({ ...base, NODE_ENV: 'production' }).settings.samplingRatio,
      ).toBe(0.1);
      expect(
        ready({ ...base, NODE_ENV: 'development' }).settings.samplingRatio,
      ).toBe(1);
    });

    it.each(['abc', 'NaN', '-1', '1.5', 'Infinity'])(
      'falls back (not 0) and warns for invalid value %s',
      (bad) => {
        const r = ready({
          ...base,
          NODE_ENV: 'production',
          OTEL_TRACES_SAMPLER_ARG: bad,
        });
        expect(r.settings.samplingRatio).toBe(0.1);
        expect(r.warnings.join('\n')).toContain('OTEL_TRACES_SAMPLER_ARG');
      },
    );

    it('accepts the boundaries 0 and 1', () => {
      expect(
        ready({ ...base, OTEL_TRACES_SAMPLER_ARG: '0' }).settings.samplingRatio,
      ).toBe(0);
      expect(
        ready({ ...base, OTEL_TRACES_SAMPLER_ARG: '1' }).settings.samplingRatio,
      ).toBe(1);
    });
  });

  it('does not trust remote parents unless explicitly asked to', () => {
    expect(ready(base).settings.trustRemoteParent).toBe(false);
    expect(
      ready({ ...base, TRACING_TRUST_REMOTE_PARENT: 'true' }).settings
        .trustRemoteParent,
    ).toBe(true);
    const bad = ready({ ...base, TRACING_TRUST_REMOTE_PARENT: 'yes' });
    expect(bad.settings.trustRemoteParent).toBe(false);
    expect(bad.warnings.join()).toContain('TRACING_TRUST_REMOTE_PARENT');
  });

  describe('batch processor settings (sdk-trace 3.x does not read OTEL_BSP_*)', () => {
    it('uses sensible production defaults', () => {
      expect(ready(base).settings.batch).toEqual(DEFAULT_BATCH);
    });
    it('reads and validates the OTEL_BSP_* variables itself', () => {
      const r = ready({
        ...base,
        OTEL_BSP_MAX_QUEUE_SIZE: '100',
        OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '500',
        OTEL_BSP_SCHEDULE_DELAY: 'x',
      });
      expect(r.settings.batch.maxQueueSize).toBe(100);
      expect(r.settings.batch.maxExportBatchSize).toBe(100); // clamped to the queue
      expect(r.settings.batch.scheduledDelayMillis).toBe(
        DEFAULT_BATCH.scheduledDelayMillis,
      );
      expect(r.warnings.length).toBe(2);
    });
  });

  describe('resource attributes', () => {
    it('OTEL_SERVICE_NAME wins over service.name in OTEL_RESOURCE_ATTRIBUTES', () => {
      const r = ready({
        ...base,
        OTEL_RESOURCE_ATTRIBUTES: 'service.name=other,service.version=1.2.3',
      });
      expect(r.settings.resourceAttributes['service.name']).toBe('svc');
      expect(r.settings.resourceAttributes['service.version']).toBe('1.2.3');
    });
    it('keeps values that contain "=" and percent-decodes them', () => {
      expect(
        parseResourceAttributes(
          'a=b=c,url=https%3A%2F%2Fx.io%3Fq%3D1,bad,=nokey',
        ),
      ).toEqual([
        ['a', 'b=c'],
        ['url', 'https://x.io?q=1'],
      ]);
    });
    it('stamps deployment.environment.name from NODE_ENV', () => {
      expect(
        ready({ ...base, NODE_ENV: 'staging' }).settings.resourceAttributes[
          'deployment.environment.name'
        ],
      ).toBe('staging');
    });
  });

  it('ignores health and metrics endpoints by default and honours an override', () => {
    expect(ready(base).settings.ignoredPaths).toEqual(['/health', '/metrics']);
    expect(
      ready({ ...base, TRACING_IGNORE_PATHS: '/ping, /ready ,nope' }).settings
        .ignoredPaths,
    ).toEqual(['/ping', '/ready']);
  });
});
