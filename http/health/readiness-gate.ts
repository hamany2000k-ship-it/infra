/**
 * Protects the Health module's aggregation from the probe traffic that reaches it — HTTP spec §11.
 *
 * `/health/ready` is hit by every orchestrator probe of every replica AND by external uptime monitors. Calling a full dependency
 * aggregation (DB ping, Redis ping, …) on each of those multiplies load on the very dependencies being checked, and one hung
 * dependency would hang the probe until the global request timeout. The gate adds, around ANY `ReadinessProvider`:
 *   - a short result cache (`cacheMs`; 0 disables) — failures are cached too, so a down dependency is not hammered;
 *   - single-flight — concurrent probes share one in-flight evaluation;
 *   - a hard per-evaluation timeout (`timeoutMs`) — a provider that hangs or throws becomes `unhealthy`, never a hung probe or 500;
 *   - NO PILE-UP: a provider call that timed out cannot be cancelled, and it is still holding its connection. While it is pending
 *     the gate does not start another one — it keeps answering `unhealthy (timeout)`. (Re-evaluating every `cacheMs` while a dependency
 *     hangs left roughly one extra pending call, and one extra held connection, per cache period: the probe itself deepened the outage.)
 *     As soon as the abandoned call settles, the next probe evaluates normally and the instance recovers without a restart.
 *
 * Pure (no Nest/Express imports) so it is unit-testable with a fake clock. The default clock is MONOTONIC (`performance.now`): a
 * backward wall-clock step must not keep serving a stale result.
 */
import { performance } from 'node:perf_hooks';
import type {
  ReadinessProvider,
  ReadinessResult,
} from './readiness-provider.port.js';

export interface ReadinessGateOptions {
  cacheMs: number;
  timeoutMs: number;
  /** Test hook. */
  now?: () => number;
}

/** The detail attached to a failed evaluation — a fixed reason, never the provider's own error text (which may name hosts). */
function failure(reason: 'timeout' | 'error'): ReadinessResult {
  return {
    status: 'unhealthy',
    components: { readiness: { status: 'unhealthy', reason } },
  };
}

export class ReadinessGate {
  private cached: { at: number; result: ReadinessResult } | undefined;
  private inflight: Promise<ReadinessResult> | undefined;
  /** A provider call that timed out and has not settled yet (it cannot be cancelled). */
  private abandoned = false;
  private readonly now: () => number;

  constructor(
    private readonly provider: ReadinessProvider,
    private readonly options: ReadinessGateOptions,
  ) {
    this.now = options.now ?? (() => performance.now());
  }

  async check(): Promise<ReadinessResult> {
    const { cacheMs } = this.options;
    if (
      cacheMs > 0 &&
      this.cached !== undefined &&
      this.now() - this.cached.at < cacheMs
    )
      return this.cached.result;
    if (this.inflight !== undefined) return this.inflight;
    this.inflight = this.evaluate().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  /** Never rejects. */
  private async evaluate(): Promise<ReadinessResult> {
    if (this.abandoned) return this.remember(failure('timeout')); // the previous call is still pending: do not start another
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: ReadinessResult;
    try {
      const call = Promise.resolve().then(() => this.provider.getReadiness());
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          this.abandoned = true;
          const release = (): void => {
            this.abandoned = false;
          };
          call.then(release, release); // a late settlement (either way) frees the gate
          reject(new TimeoutMarker());
        }, this.options.timeoutMs);
        timer.unref?.();
      });
      result = await Promise.race([call, timeout]);
    } catch (error) {
      result = failure(error instanceof TimeoutMarker ? 'timeout' : 'error');
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return this.remember(result);
  }

  private remember(result: ReadinessResult): ReadinessResult {
    this.cached = { at: this.now(), result };
    return result;
  }
}

class TimeoutMarker extends Error {}
