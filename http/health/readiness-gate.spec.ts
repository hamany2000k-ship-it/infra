import { ReadinessGate } from './readiness-gate.js';
import type {
  ReadinessProvider,
  ReadinessResult,
} from './readiness-provider.port.js';

const healthy: ReadinessResult = {
  status: 'healthy',
  components: { db: 'up' },
};

function provider(
  impl: () => ReadinessResult | Promise<ReadinessResult>,
): ReadinessProvider & { calls: number } {
  const p = {
    calls: 0,
    getReadiness() {
      p.calls += 1;
      return impl();
    },
  };
  return p;
}

describe('ReadinessGate', () => {
  it('returns the provider result', async () => {
    const gate = new ReadinessGate(
      provider(() => healthy),
      { cacheMs: 0, timeoutMs: 1000 },
    );
    expect(await gate.check()).toEqual(healthy);
  });

  it('caches a result for cacheMs and re-evaluates afterwards', async () => {
    let now = 1_000;
    const p = provider(() => healthy);
    const gate = new ReadinessGate(p, {
      cacheMs: 500,
      timeoutMs: 1000,
      now: () => now,
    });
    await gate.check();
    now += 400;
    await gate.check();
    expect(p.calls).toBe(1);
    now += 200; // 600 ms since the evaluation
    await gate.check();
    expect(p.calls).toBe(2);
  });

  it('cacheMs=0 disables caching', async () => {
    const p = provider(() => healthy);
    const gate = new ReadinessGate(p, { cacheMs: 0, timeoutMs: 1000 });
    await gate.check();
    await gate.check();
    expect(p.calls).toBe(2);
  });

  it('single-flight: concurrent probes share one evaluation', async () => {
    let release!: () => void;
    const p = provider(
      () =>
        new Promise<ReadinessResult>(
          (resolve) => (release = () => resolve(healthy)),
        ),
    );
    const gate = new ReadinessGate(p, { cacheMs: 0, timeoutMs: 5000 });
    const all = Promise.all([gate.check(), gate.check(), gate.check()]);
    await new Promise((r) => setTimeout(r, 10));
    release();
    const results = await all;
    expect(p.calls).toBe(1);
    expect(results.every((r) => r.status === 'healthy')).toBe(true);
  });

  it('a provider that hangs becomes unhealthy (reason: timeout) instead of hanging the probe', async () => {
    const gate = new ReadinessGate(
      provider(() => new Promise<ReadinessResult>(() => undefined)),
      { cacheMs: 0, timeoutMs: 30 },
    );
    const started = Date.now();
    const result = await gate.check();
    expect(result.status).toBe('unhealthy');
    expect(result.components).toEqual({
      readiness: { status: 'unhealthy', reason: 'timeout' },
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('a provider that throws becomes unhealthy (reason: error) and its message is NOT exposed', async () => {
    const gate = new ReadinessGate(
      provider(() => {
        throw new Error('connect ECONNREFUSED 10.0.3.4:5432');
      }),
      { cacheMs: 0, timeoutMs: 1000 },
    );
    const result = await gate.check();
    expect(result.status).toBe('unhealthy');
    expect(JSON.stringify(result)).not.toContain('10.0.3.4');
    expect(result.components).toEqual({
      readiness: { status: 'unhealthy', reason: 'error' },
    });
  });

  describe('no pile-up behind a hung dependency', () => {
    it('while an abandoned (timed-out) call is still pending, the gate does NOT start another one', async () => {
      let release!: (r: ReadinessResult) => void;
      const p = provider(
        () => new Promise<ReadinessResult>((resolve) => (release = resolve)),
      );
      let now = 0;
      const gate = new ReadinessGate(p, {
        cacheMs: 100,
        timeoutMs: 20,
        now: () => now,
      });
      expect((await gate.check()).components).toEqual({
        readiness: { status: 'unhealthy', reason: 'timeout' },
      });
      for (let i = 0; i < 5; i += 1) {
        now += 150; // the cache expires each time — a naive gate would call the provider again every period
        expect((await gate.check()).status).toBe('unhealthy');
      }
      expect(p.calls).toBe(1); // ONE pending call, not six
      release(healthy);
    });

    it('recovers by itself as soon as the abandoned call settles — no restart needed', async () => {
      let release!: (r: ReadinessResult) => void;
      let first = true;
      const p = provider(() => {
        if (first) {
          first = false;
          return new Promise<ReadinessResult>((resolve) => (release = resolve));
        }
        return healthy;
      });
      let now = 0;
      const gate = new ReadinessGate(p, {
        cacheMs: 100,
        timeoutMs: 20,
        now: () => now,
      });
      expect((await gate.check()).status).toBe('unhealthy');
      release(healthy);
      await new Promise((r) => setTimeout(r, 5)); // let the late settlement free the gate
      now += 150;
      expect((await gate.check()).status).toBe('healthy');
      expect(p.calls).toBe(2);
    });

    it('a late REJECTION also frees the gate (and is not an unhandled rejection)', async () => {
      let fail!: (e: Error) => void;
      let first = true;
      const p = provider(() => {
        if (first) {
          first = false;
          return new Promise<ReadinessResult>(
            (_resolve, reject) => (fail = reject),
          );
        }
        return healthy;
      });
      let now = 0;
      const gate = new ReadinessGate(p, {
        cacheMs: 100,
        timeoutMs: 20,
        now: () => now,
      });
      await gate.check();
      fail(new Error('connection reset'));
      await new Promise((r) => setTimeout(r, 5));
      now += 150;
      expect((await gate.check()).status).toBe('healthy');
    });
  });

  it('the default clock is MONOTONIC: a wall-clock jump neither expires nor extends the cache', async () => {
    const spy = vi.spyOn(Date, 'now');
    try {
      const p = provider(() => healthy);
      const gate = new ReadinessGate(p, { cacheMs: 60_000, timeoutMs: 1000 });
      await gate.check();
      spy.mockReturnValue(Date.now() + 3_600_000); // NTP / manual step forward by an hour
      await gate.check();
      spy.mockReturnValue(Date.now() - 7_200_000); // …and back by two
      await gate.check();
      expect(p.calls).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('failures are cached too (a down dependency is not hammered), then recover on the next evaluation', async () => {
    let now = 0;
    let fail = true;
    const p = provider(() => {
      if (fail) throw new Error('down');
      return healthy;
    });
    const gate = new ReadinessGate(p, {
      cacheMs: 1000,
      timeoutMs: 1000,
      now: () => now,
    });
    expect((await gate.check()).status).toBe('unhealthy');
    fail = false;
    now += 500;
    expect((await gate.check()).status).toBe('unhealthy'); // still cached
    expect(p.calls).toBe(1);
    now += 600;
    expect((await gate.check()).status).toBe('healthy');
    expect(p.calls).toBe(2);
  });
});
