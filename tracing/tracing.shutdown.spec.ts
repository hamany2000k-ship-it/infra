import { vi } from 'vitest';
import { shutdownTracing } from './tracing.shutdown.js';

afterEach(() => vi.useRealTimers());

describe('shutdownTracing', () => {
  it('skips when no SDK is running', async () => {
    await expect(shutdownTracing(undefined, 10)).resolves.toBe('skipped');
  });

  it('reports flushed when shutdown resolves', async () => {
    await expect(
      shutdownTracing({ shutdown: () => Promise.resolve() }, 1_000),
    ).resolves.toBe('flushed');
  });

  it('swallows a rejected flush (collector down) — never breaks the shutdown order', async () => {
    const sdk = {
      shutdown: () => Promise.reject(new Error('collector unreachable')),
    };
    await expect(shutdownTracing(sdk, 1_000)).resolves.toBe('flushed');
  });

  it('is BOUNDED: a hanging flush is abandoned after the timeout', async () => {
    vi.useFakeTimers();
    const sdk = { shutdown: () => new Promise<void>(() => undefined) };
    const pending = shutdownTracing(sdk, 5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toBe('timed-out');
  });

  it('is idempotent per SDK: concurrent and repeated calls share one shutdown()', async () => {
    const shutdown = vi.fn(() => Promise.resolve());
    const sdk = { shutdown };
    const [a, b] = await Promise.all([
      shutdownTracing(sdk, 1_000),
      shutdownTracing(sdk, 1_000),
    ]);
    await shutdownTracing(sdk, 1_000);
    expect([a, b]).toEqual(['flushed', 'flushed']);
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('a different SDK instance is shut down independently', async () => {
    const one = vi.fn(() => Promise.resolve());
    const two = vi.fn(() => Promise.resolve());
    await shutdownTracing({ shutdown: one }, 1_000);
    await shutdownTracing({ shutdown: two }, 1_000);
    expect(one).toHaveBeenCalledTimes(1);
    expect(two).toHaveBeenCalledTimes(1);
  });

  it('does not leave its timer behind after a fast flush', async () => {
    vi.useFakeTimers();
    await shutdownTracing({ shutdown: () => Promise.resolve() }, 5_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
