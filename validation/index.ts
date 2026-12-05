/**
 * validation/index.ts — the ONLY public surface of the Validation module (§12),
 * mirroring config/, tracing/, logger/ and errors/ index.ts. Everything else is
 * unreachable from outside `validation/`, enforced by the same ESLint boundary
 * rule every other module uses.
 *
 * `ZodValidationPipe` IS exported (E-V1): the route audits and an application that targets an older Nest need the class.
 * On Nest 12 `APP_PIPE` reaches WebSocket gateways too (re-verified with a real socket.io client — `validation.ws.spec.ts`),
 * so `ValidationModule` alone covers HTTP handlers AND gateways; an explicit `@UsePipes(ZodValidationPipe)` is unnecessary
 * and harmless (the pipe never parses a value it already produced — E-V8).
 *
 * Added by the production review (E-V8 … E-V12, see the guide's decision log):
 *  - `queryBoolean()` / `queryInt()` — the two query-string coercions authors get wrong (§6);
 *  - `findUnvalidatedRouteInputs()` / `assertRouteInputsValidated()` — a CI audit that fails when a
 *    handler takes a `@Body()` / whole-object `@Query()` — or a gateway's `@MessageBody()` — that is not a
 *    `createZodDto()` class (the Pipe's narrow scope makes that mistake otherwise invisible).
 *
 * Added by the second production review (E-V13 … E-V19, see the guide's decision log):
 *  - `boundedArray()` / `isoDate()` / `isoDateTime()` / `text()` — the four input-shape primitives whose obvious Zod
 *    spelling is wrong for a public input (`z.array().max()` parses every element first on Zod < 4.6.6 and only
 *    short-circuits when the cap is the leading check on later versions, `z.coerce.date()` turns `null` into 1970 and
 *    Feb 31 into March 3, `z.string()` accepts NUL);
 *  - `isZodErrorLike()` / `summarizeZodIssues()` — the ONE copy of the Zod-error contract that Queue, Idempotency and
 *    Errors each wrote privately (modules ABOVE Validation may import it; this module imports nobody);
 *  - `isValidationPipeRegistered()` and the stricter route audit (the pipe must actually be switched on);
 *  - `inspectSchemaBounds()` / `findUnboundedRouteSchemas()` / `assertRouteSchemasBounded()` — the schema policy audit
 *    (architecture principle 18: no unbounded collection on a public input).
 *
 * Dependency direction (architecture principle 10): Validation is Layer 1 and imports NOTHING from the project — no
 * Layer 0 module either, and never a sibling or a higher layer. Everything above may use this index; this index never
 * reaches up. `boundary.spec.ts` enforces it for production code AND for the specs in this folder.
 *
 * What is NOT here, on purpose:
 *  - any token — `validation.tokens.ts` is intentionally empty (§12).
 *  - any schema — Validation provides the mechanism, domain modules own the
 *    business shapes (§3).
 */
export { createZodDto } from './dto/create-zod-dto.js';
export type { ZodDto } from './dto/create-zod-dto.js';
export { validate } from './validate.js';
export { queryBoolean, queryInt } from './schemas/query-schemas.js';
export {
  boundedArray,
  isoDate,
  isoDateTime,
  text,
} from './schemas/primitives.js';
export { isZodErrorLike, summarizeZodIssues } from './zod-error.js';
export type { ZodErrorLike } from './zod-error.js';
export {
  findUnvalidatedRouteInputs,
  assertRouteInputsValidated,
  isValidationPipeRegistered,
} from './testing/route-input-audit.js';
export type {
  RouteInputAuditOptions,
  UnvalidatedRouteInput,
} from './testing/route-input-audit.js';
export {
  inspectSchemaBounds,
  findUnboundedRouteSchemas,
  assertRouteSchemasBounded,
} from './testing/schema-policy-audit.js';
export type {
  RouteSchemaFinding,
  SchemaBoundsFinding,
  SchemaPolicyAllowance,
  SchemaPolicyAuditOptions,
  SchemaPolicyRule,
} from './testing/schema-policy-audit.js';
export { ZodValidationPipe } from './pipes/zod-validation.pipe.js';
export { ValidationModule } from './validation.module.js';
