import { HealthController } from './health.controller.js';
import { READINESS_PROVIDER } from '../http.tokens.js';
import { HEALTH_ROUTE_METADATA } from './health.metadata.js';
import {
  markDraining,
  resetShutdownStateForTests,
} from '../shutdown/shutdown-state.js';
import type {
  ReadinessProvider,
  ReadinessResult,
} from './readiness-provider.port.js';
import type { HttpConfig } from '../config/http.schema.js';

type Health = HttpConfig['health'];
// `failWithoutProvider` is deliberately UNSET: the controller decides from the environment (closed in production, open elsewhere).
const defaults: Health = {
  exposeDetails: false,
  readinessCacheMs: 0,
  readinessTimeoutMs: 1000,
};

function build(
  opts: {
    health?: Partial<Health>;
    provider?: ReadinessProvider;
    production?: boolean;
  } = {},
) {
  const warnings: string[] = [];
  const config = {
    getNamespace: () => ({ health: { ...defaults, ...opts.health } }),
    isProduction: () => opts.production ?? false,
  };
  const logger = { warn: (m: string) => void warnings.push(m) };
  const controller = new HealthController(
    config as never,
    logger as never,
    opts.provider,
  );
  return { controller, warnings };
}

function fakeRes() {
  const out: {
    status?: number;
    body?: unknown;
    headers: Record<string, string>;
  } = { headers: {} };
  const res = {
    setHeader: (k: string, v: string) => void (out.headers[k] = v),
    status: (code: number) => {
      out.status = code;
      return { json: (b: unknown) => void (out.body = b) };
    },
  };
  return { res, out };
}

const provider = (
  result: ReadinessResult | (() => never),
): ReadinessProvider => ({
  getReadiness: typeof result === 'function' ? result : () => result,
});

describe('HealthController (§11)', () => {
  beforeEach(() => resetShutdownStateForTests());
  afterEach(() => resetShutdownStateForTests());

  describe('contract with Security', () => {
    it("is marked public with the exact metadata key Security's @Public() sets, and exempt from the API envelope", () => {
      // The literals are pinned here; `errors/integration/http-contracts.integration.spec.ts` pins them against the owning decorators.
      expect(HEALTH_ROUTE_METADATA).toEqual({
        public: 'security:isPublic',
        skipEnvelope: 'api:skipEnvelope',
      });
      expect(Reflect.getMetadata('security:isPublic', HealthController)).toBe(
        true,
      );
      expect(Reflect.getMetadata('api:skipEnvelope', HealthController)).toBe(
        true,
      );
    });

    it('injects the readiness provider through the public READINESS_PROVIDER token', () => {
      expect(typeof READINESS_PROVIDER).toBe('symbol');
    });
  });

  describe('routes (architecture §23 names AND the short forms)', () => {
    const paths = (method: keyof HealthController) => {
      const p = Reflect.getMetadata(
        'path',
        HealthController.prototype[method],
      ) as string | string[];
      return Array.isArray(p) ? p : [p];
    };
    it('serves liveness under both names and readiness under both names', () => {
      expect([...paths('live')].sort()).toEqual(['live', 'liveness']);
      expect([...paths('ready')].sort()).toEqual(['readiness', 'ready']);
      expect(Reflect.getMetadata('path', HealthController)).toBe('health');
    });
  });

  describe('GET /health/live', () => {
    it('always answers ok — even while draining', () => {
      const { controller } = build();
      markDraining();
      expect(controller.live()).toEqual({ status: 'ok' });
    });
  });

  describe('GET /health/ready', () => {
    it('answers 503 as soon as shutdown begins, without consulting the provider', async () => {
      let called = 0;
      const { controller } = build({
        provider: { getReadiness: () => (called++, { status: 'healthy' }) },
      });
      markDraining();
      const { res, out } = fakeRes();
      await controller.ready(res as never);
      expect(out.status).toBe(503);
      expect(out.body).toEqual({ status: 'unhealthy' });
      expect(called).toBe(0);
    });

    it('healthy → 200; degraded → 200 (an OPTIONAL dependency is down: restarting/removing the pod would not fix it); unhealthy → 503', async () => {
      for (const [status, code] of [
        ['healthy', 200],
        ['degraded', 200],
        ['unhealthy', 503],
      ] as const) {
        const { controller } = build({ provider: provider({ status }) });
        const { res, out } = fakeRes();
        await controller.ready(res as never);
        expect(out.status).toBe(code);
        expect((out.body as { status: string }).status).toBe(status); // the body still tells the truth about a degraded instance
      }
    });

    it('never caches the HTTP response itself', async () => {
      const { controller } = build({
        provider: provider({ status: 'healthy' }),
      });
      const { res, out } = fakeRes();
      await controller.ready(res as never);
      expect(out.headers['Cache-Control']).toBe('no-store');
    });

    it('hides per-dependency components by default (the route is unauthenticated)', async () => {
      const { controller } = build({
        provider: provider({
          status: 'healthy',
          components: { database: 'up' },
        }),
      });
      const { res, out } = fakeRes();
      await controller.ready(res as never);
      expect(out.body).toEqual({ status: 'healthy' });
    });

    it('returns components when http.health.exposeDetails=true', async () => {
      const { controller } = build({
        health: { exposeDetails: true },
        provider: provider({
          status: 'healthy',
          components: { database: 'up' },
        }),
      });
      const { res, out } = fakeRes();
      await controller.ready(res as never);
      expect(out.body).toEqual({
        status: 'healthy',
        components: { database: 'up' },
      });
    });

    it('a provider that throws yields 503, not a 500, and leaks nothing', async () => {
      const { controller } = build({
        provider: provider(() => {
          throw new Error('connect ECONNREFUSED 10.0.3.4:5432');
        }),
      });
      const { res, out } = fakeRes();
      await controller.ready(res as never);
      expect(out.status).toBe(503);
      expect(JSON.stringify(out.body)).not.toContain('10.0.3.4');
    });

    it('with NO provider and failWithoutProvider UNSET: open outside production (HTTP works standalone in development)…', async () => {
      const { controller } = build();
      const { res, out } = fakeRes();
      await controller.ready(res as never);
      expect(out.status).toBe(200);
    });

    it('…but CLOSED in production: an instance that checks nothing must not be reported ready', async () => {
      const { controller } = build({ production: true });
      const { res, out } = fakeRes();
      await controller.ready(res as never);
      expect(out.status).toBe(503);
      expect(out.body).toEqual({ status: 'unhealthy' });
    });

    it('an explicit failWithoutProvider wins over the environment, in both directions', async () => {
      const closed = build({ health: { failWithoutProvider: true } }); // not production, explicit true
      const a = fakeRes();
      await closed.controller.ready(a.res as never);
      expect(a.out.status).toBe(503);
      expect(a.out.body).toEqual({ status: 'unhealthy' });

      const open = build({
        production: true,
        health: { failWithoutProvider: false },
      }); // production, explicit false
      const b = fakeRes();
      await open.controller.ready(b.res as never);
      expect(b.out.status).toBe(200);
    });

    it('failWithoutProvider is irrelevant once a provider IS registered', async () => {
      const { controller } = build({
        production: true,
        health: { failWithoutProvider: true },
        provider: provider({ status: 'healthy' }),
      });
      const { res, out } = fakeRes();
      await controller.ready(res as never);
      expect(out.status).toBe(200);
    });

    it('the readiness alias answers exactly like the short route (same handler)', () => {
      expect(
        Reflect.getMetadata('path', HealthController.prototype.ready),
      ).toEqual(expect.arrayContaining(['ready', 'readiness']));
    });
  });

  describe('boot-time warning for a missing provider', () => {
    it('production, failWithoutProvider unset: warns that readiness is 503 until a provider exists, and names the explicit opt-out', () => {
      const { controller, warnings } = build({ production: true });
      controller.onModuleInit();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('READINESS_PROVIDER');
      expect(warnings[0]).toContain('answers 503');
      expect(warnings[0]).toContain(
        'HTTP__HEALTH__FAIL_WITHOUT_PROVIDER=false',
      );
    });

    it('production, failWithoutProvider=false: warns that readiness is fail-OPEN — a visible decision, never a silent one', () => {
      const { controller, warnings } = build({
        production: true,
        health: { failWithoutProvider: false },
      });
      controller.onModuleInit();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('fail-open');
    });

    it('stays quiet outside production, and when a provider IS registered', () => {
      const a = build({ production: false });
      a.controller.onModuleInit();
      expect(a.warnings).toHaveLength(0);
      const b = build({
        production: true,
        provider: provider({ status: 'healthy' }),
      });
      b.controller.onModuleInit();
      expect(b.warnings).toHaveLength(0);
    });

    it('warns (any env) that readiness is 503 when failWithoutProvider is explicitly on', () => {
      const { controller, warnings } = build({
        health: { failWithoutProvider: true },
      });
      controller.onModuleInit();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('answers 503');
    });
  });
});
