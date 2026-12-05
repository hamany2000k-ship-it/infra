/**
 * `ZodValidationPipe` — Validation spec §4, §6, §8. The one pipe applied to every
 * handler parameter in the system (registered once via `APP_PIPE`, §10). It does
 * exactly one thing: when a parameter's declared type is a `createZodDto()` class,
 * validate the incoming value with that class's schema.
 *
 * NO CONSTRUCTOR DEPENDENCIES (§4). The schema is read straight off
 * `ArgumentMetadata.metatype` — the object Nest already resolves from the
 * parameter's declared type — so there is no `Reflector`, no per-route
 * decorator and nothing for `validation.tokens.ts` to hold (§12). This is also
 * why the class declares no constructor at all: a constructor here would be the
 * first step toward a dependency §2 forbids.
 *
 * DELIBERATELY NARROW SCOPE (§4). A parameter whose declared type is not a
 * `createZodDto()` class — a plain `string`, a hand-written interface (which
 * reflects as `Object`), `@Param('id') id: string` — is returned untouched,
 * by reference, completely unexamined. This Pipe validates what was declared to
 * be validated and never infers a schema for a type that did not opt in.
 * `isZodDto` is the sole signal; `String`/`Number`/`Object` have no such static.
 * (That narrowness makes a forgotten DTO INVISIBLE — `@Body() b: SomeInterface` is
 * accepted unvalidated, silently. `testing/route-input-audit.ts` exists to catch it in CI.)
 *
 * UNIFORM ACROSS `metadata.type` (§6). The Pipe never branches on
 * `'body' | 'query' | 'param' | 'custom'`. Query strings and route params arrive
 * as strings, so it is the SCHEMA AUTHOR's job to declare `z.coerce.*` /
 * `z.enum([...]).transform(...)` where the transport needs it — not the Pipe's job
 * to guess. That keeps the mechanism honest: one validation call, everywhere.
 *
 * THE FAILURE PATH IS A RAW `ZodError` (§8) — the very instance Zod constructed, never caught,
 * never wrapped, nothing imported from `errors/`. Wrapping it in Errors' `ValidationError` would
 * need a lateral Layer 1 → Layer 1 import (Validation → Errors), which this project forbids in
 * both directions.
 *
 * REQUEST-ORIGIN FLAG (review F-01). Errors' mapper must tell "the client sent bad input" (400)
 * from "application code failed to parse something internal" (a defect → 500): a `schema.parse()`
 * on an upstream response or a DB row throws exactly the same `ZodError`. The Pipe is the one
 * place that KNOWS the failed value came from the request, so it sets a non-enumerable
 * `requestValidation = true` on the error it throws (a plain string property — no import, no
 * shared symbol) and Errors' case 3 keys on it. To do that without a try/catch the Pipe calls
 * `.safeParse()` and throws `result.error` itself — byte-for-byte what `.parse()` throws (it is
 * implemented as exactly that), so the failure contract is unchanged. `validate()` deliberately
 * does NOT set the flag: it serves Queue/Event boundaries, and a ZodError from there is not an
 * HTTP client error.
 *
 * SHAPE ONLY (§7, §15 #4). The value is never stripped, escaped or sanitized
 * here — `z.string()` accepting `<script>` is correct; sanitization depends on
 * what the string becomes and belongs to Security or the domain. Size limits
 * are HTTP's (§7), and nothing here logs: Errors' filter logs every caught
 * exception exactly once (§15 #8).
 *
 * WEBSOCKET GATEWAYS (E-V1, re-verified on Nest 12). Nest 12 hands the application config to the WS pipes context, so the
 * global `APP_PIPE` reaches a gateway's `@MessageBody()` — no `@UsePipes` is needed (see `validation.module.ts` and the real
 * socket.io test `validation.ws.spec.ts`). The class stays exported from `index.ts` for the audits and for applications that
 * target an older Nest, where a gateway still has to apply this very class itself (it is the SAME class, not a second
 * `WsZodValidationPipe` — §15 #7).
 *
 * APPLYING IT TO AN HTTP HANDLER IS NOW HARMLESS (E-V6, hardened E-V8). There `APP_PIPE`
 * already runs it; Nest runs both, and the second `.parse()` used to receive the FIRST
 * parse's OUTPUT — harmless for idempotent schemas and fatal for §6's mandated boolean
 * shape (`z.enum(['true','false']).transform(...)` — the transformed `true` is no longer a
 * valid enum member): every request failed, defaults included (reproduced). A value this
 * pipe has already produced FROM THE SAME SCHEMA is now recognised and returned as is.
 * (Keyed by schema on purpose: an object one schema produced must still be validated by a
 * DIFFERENT schema — a permissive `z.any()` DTO must not exempt the same body from a strict one.)
 * It is still wrong to do — `APP_PIPE` already covers HTTP — it just no longer breaks the route.
 */
import {
  Injectable,
  type ArgumentMetadata,
  type PipeTransform,
} from '@nestjs/common';
import type { ZodDto } from '../dto/create-zod-dto.js';

/** output object → the schema that produced it (weak: never keeps a request's data alive). */
const producedBy = new WeakMap<object, unknown>();

/** Registered once through `APP_PIPE` (`ValidationModule`) — it reaches HTTP handlers AND, on Nest 12, WebSocket gateways. An extra `@UsePipes(ZodValidationPipe)` is unnecessary and harmless (E-V6/E-V8: it never parses its own output again). */
@Injectable()
export class ZodValidationPipe implements PipeTransform {
  transform(value: unknown, metadata: ArgumentMetadata): unknown {
    // `metatype` is Nest's `Type<any> | undefined`; narrowing it to ZodDto is sound only because the
    // very next line checks the discriminating static before anything ZodDto-specific is touched.
    const metatype = metadata.metatype as ZodDto | undefined;
    if (!metatype?.isZodDto) return value; // not a Zod-declared param — pass through untouched (§4 scope rule)

    const schema = metatype.schema;
    // A class that CLAIMS to be a DTO but carries no schema (a hand-written `static isZodDto = true`, a
    // mocked DTO, a version mismatch) used to fail as `TypeError: Cannot read properties of undefined`
    // deep inside the pipe — a bare 500 with no hint of the cause. Say what is wrong instead.
    if (typeof schema?.safeParse !== 'function')
      throw new TypeError(
        `${metatype.name || 'A class'} is marked isZodDto but carries no Zod schema — declare it with createZodDto(schema)`,
      );

    if (
      typeof value === 'object' &&
      value !== null &&
      producedBy.get(value) === schema
    )
      return value; // already parsed by THIS schema (APP_PIPE + an explicit @UsePipes) — never parse an output again. Objects and arrays only: a schema whose OUTPUT is a primitive cannot be recognised (a DTO is an object schema, so this never applies to one).

    const result = schema.safeParse(value);
    if (!result.success) {
      // The ZodError Zod itself built, thrown as is (§8) — flagged as request-origin for Errors' mapper (see header).
      Object.defineProperty(result.error, 'requestValidation', {
        value: true,
        enumerable: false,
        configurable: true,
      });
      throw result.error;
    }
    const parsed = result.data;
    if (typeof parsed === 'object' && parsed !== null)
      producedBy.set(parsed, schema);
    return parsed;
  }
}
