/**
 * Route-metadata keys the health routes carry for OTHER modules' global machinery. HTTP cannot import those modules (Layer 1
 * siblings / later layers), so it sets the same plain metadata keys their own decorators set. They are exported (see `index.ts`)
 * so a spec that is allowed to know both sides can pin each key against the decorator that owns it
 * (`errors/integration/http-contracts.integration.spec.ts`).
 *
 *  - `security:isPublic`  — Security's `@Public()`: an orchestrator's probe carries no bearer token, and a 401 here restarts every
 *                           healthy pod.
 *  - `api:skipEnvelope`   — API Infrastructure's `@SkipEnvelope()` (its spec §4.5 names `/health/live` and `/health/ready`): a global
 *                           `EnvelopeInterceptor` would otherwise wrap `/health/live` as `{ data: { status: 'ok' }, meta }`, and the
 *                           probe body is documented as exactly `{ "status": "ok" }`.
 */
export const HEALTH_ROUTE_METADATA = {
  public: 'security:isPublic',
  skipEnvelope: 'api:skipEnvelope',
} as const;
