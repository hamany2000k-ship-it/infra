/**
 * `ValidationModule` — Validation spec §10. Registers `ZodValidationPipe`
 * through Nest's own `APP_PIPE` token, which wires it into HTTP's authoritative
 * pipeline (HTTP spec §3) at step 7 — after Guards and the before-handler
 * Interceptor phase, before the route handler. `AppModule`, the composition root,
 * imports this once, plainly (`imports: [ValidationModule]`); nothing else imports
 * it. Same attach-via-framework-token mechanism HTTP §14 and Errors §15 use for
 * their own siblings, so there is no lateral Layer 1 import in either direction.
 *
 * No `forRoot()` and no `forFeature()` (§10): there is nothing per-consumer to
 * register — a DTO registers itself by being declared via `createZodDto()` (§4),
 * and a Queue/Event boundary just calls `validate()` (§9). Unlike `ErrorsModule`
 * it is not `@Global()`: it exports nothing, because nothing is meant to be
 * resolved from it through DI (§12 — the tokens file is intentionally empty).
 *
 * ── Finding on spec §11 (SPEC-ERRATA E-V1) — re-verified on Nest 12 ──────
 * §11 claims `APP_PIPE`, unlike `APP_FILTER`, "applies uniformly" to WebSocket `@MessageBody()` parameters. On Nest 11.2.7 that
 * was FALSE: `SocketModule` built the WS context with `new PipesContextCreator(container)` — no `ApplicationConfig` — so the
 * global pipe never ran for a gateway, and every gateway had to opt in with `@UsePipes(ZodValidationPipe)`.
 *
 * On the installed Nest 12 it is TRUE. `SocketModule.getContextCreator()` now passes the application config to the Pipes,
 * Guards and Interceptors context creators (`new PipesContextCreator(container, config)`), so `APP_PIPE` reaches a gateway —
 * probed with a REAL socket.io client in `validation.ws.spec.ts`: a valid payload arrives parsed (schema defaults applied) and an
 * invalid one never reaches the handler, with no `@UsePipes` anywhere. (`ExceptionFiltersContext` still receives NO config, so
 * `APP_FILTER` still does not reach a gateway — that half of the Errors §9 finding stands; see `errors/`.)
 *
 * Consequences: registering `ValidationModule` now covers gateways as well as HTTP handlers, and the per-gateway
 * `@UsePipes(ZodValidationPipe)` the older finding required is unnecessary. It stays HARMLESS — the Pipe recognises a value it
 * already produced from the same schema (E-V8), so APP_PIPE + `@UsePipes` never parses twice (also pinned on the real
 * transport) — which keeps a gateway written for Nest 11 working unchanged. `ZodValidationPipe` therefore stays exported
 * (the audits, and an application that targets an older Nest, need the class). The tests are the guard: a Nest upgrade that
 * changes this turns `validation.ws.spec.ts` red instead of silently disabling validation for every gateway.
 */
import { Module } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { ZodValidationPipe } from './pipes/zod-validation.pipe.js';

@Module({
  providers: [{ provide: APP_PIPE, useClass: ZodValidationPipe }],
})
export class ValidationModule {}
