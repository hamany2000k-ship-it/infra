/**
 * `ReadinessProvider` — the shape `/health/ready` needs from "the Health
 * aggregator module" (HTTP spec §11), which does not exist yet in this
 * project. See `http.tokens.ts`'s own comment on `READINESS_PROVIDER` and
 * SPEC-ERRATA.md E-H1 for why this port and token live here rather than
 * HTTP silently doing its own aggregation (§16's file comment is explicit:
 * "routes only; aggregation lives in the Health module").
 */
/**
 * What the instance can do, as the orchestrator's probe will read it:
 *   - `healthy`   → 200
 *   - `degraded`  → 200, and the body says so. An OPTIONAL dependency (search, media, notifications — architecture §6) is down: the
 *                   service still does its main job, so the load balancer must keep sending it traffic. Answering 503 here would
 *                   make EVERY replica unready at once — a full outage caused by a non-critical dependency.
 *   - `unhealthy` → 503. Only a REQUIRED dependency (database, cache the request path cannot live without) may produce this.
 * The provider owns that classification; HTTP only maps it to a status code.
 */
export type ReadinessStatus = 'healthy' | 'degraded' | 'unhealthy';

export interface ReadinessResult {
  status: ReadinessStatus;
  /** Per-dependency detail, whatever shape the Health module decides on —
   *  intentionally loose here since HTTP does not own or interpret it. */
  components?: Record<string, unknown>;
}

export interface ReadinessProvider {
  getReadiness(): ReadinessResult | Promise<ReadinessResult>;
}
