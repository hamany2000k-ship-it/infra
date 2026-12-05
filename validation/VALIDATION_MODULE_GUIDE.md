# Validation Module — Reference & Use Guide

> **Layer 1 (Platform) infrastructure module** · NestJS 11 + TypeScript · Zod 3.25.76 · plain `Symbol()` tokens (none needed) · zero project dependencies
>
> **Last verified:** 26 Oct 2026 — sandbox with the whole `infrastructure/` folder: Validation **12 suites / 386 tests** and Errors **10 suites / 133 tests** green,
> `tsc` clean for the module, **15 of 15** injected regressions caught by the new guards (§11.4). Whole-repo run: 180 suites green; 13 unrelated suites
> (idempotency, resilience, tracing, config sources, `sanitize-html`) fail **identically on the untouched original code** — sandbox package issues, not this module.
> **E-V23 (Errors review F-01):** the pipe now flags the `ZodError` it throws as request-origin; `validate()` does not.
> Re-run `npm test -- src/infrastructure/validation/` on your machine to close that out (see [§12](#12-verification-procedure)).
>
> **Second production review (E-V13 … E-V23):** the audit now proves the pipe is on, `boundedArray` / `isoDate` / `isoDateTime` / `text` replace four wrong-by-default Zod spellings,
> the schema policy audit enforces principle 18, one `isZodErrorLike` replaces three private copies, and two specs that depended UPWARD (on Errors, on `AppModule`) were moved out.

---

## 0. How to use this document

| You want to… | Read |
|---|---|
| Use the module in a feature right now | [§7 Use guide](#7-use-guide) and the [§7.10 cheat sheet](#710-cheat-sheet) |
| Understand *why* it is built this way | [§2](#2-design-principles-the-why), [§3](#3-architecture) |
| Look up an exact signature or behavior | [§5 API reference](#5-api-reference), [§6 Behavior](#6-behavior-reference) |
| Avoid the traps | [§8 Anti-patterns](#8-rules--anti-patterns), [§9 Known limitations](#9-known-limitations--gotchas) |
| Change the module | [§14 Changing it safely](#14-changing-the-module-safely) |
| **Start a new AI session without re-sending the project** | [§15 Handoff brief](#15-handoff-brief-for-a-new-ai-session) + [Appendix B](#appendix-b--verbatim-source) |

Conventions: a bare `§N` means the **Validation spec** (`validation-spec_v1.md`). References to other specs are prefixed
(*Errors spec §7*, *HTTP spec §3*). `E-V#` are this module's proposed `SPEC-ERRATA` entries (full text in `findings/FINDINGS.md`).

---

## 1. At a glance

| | |
|---|---|
| **What it does** | Validates handler inputs (body, query, params) against Zod schemas that are declared **once**, and lets the *same* schema object be reused at Queue/Event boundaries. |
| **Position** | Layer 1 (Platform), sibling of HTTP, Security, API Infrastructure, Errors. |
| **Depends on (project)** | **Nothing.** No Config, Logger, Tracing, Errors, HTTP. |
| **Depends on (npm)** | `zod`, `@nestjs/common`, `@nestjs/core` — and nothing else. |
| **Public surface** (`index.ts`) | The §12 five — `createZodDto`, `ZodDto` *(type)*, `validate`, `ZodValidationPipe`, `ValidationModule` — plus the review additions: `queryBoolean`, `queryInt` (E-V10); `findUnvalidatedRouteInputs`, `assertRouteInputsValidated`, `isValidationPipeRegistered` (E-V9/13/14); `boundedArray`, `isoDate`, `isoDateTime`, `text` (E-V15–17); `inspectSchemaBounds`, `findUnboundedRouteSchemas`, `assertRouteSchemasBounded` (E-V15); `isZodErrorLike`, `summarizeZodIssues` (E-V18). Exactly these — `boundary.spec.ts` pins the list. |
| **DI tokens** | None. `validation.tokens.ts` is intentionally empty (`export {};`). |
| **Registers** | `ZodValidationPipe` via Nest's `APP_PIPE` — global for HTTP. |
| **On failure** | Throws a **raw `ZodError`** — never wrapped. Errors' mapper turns it into the 400 body. |
| **Does not do** | Logging, metrics, health, sanitization (incl. Unicode normalisation and HTML — Security's), size limits (HTTP's), JSON-depth limits (Security's), WebSocket auto-validation, gateway auditing (Realtime's). |
| **Tests** | 386 in `validation/` (12 suites) + 21 in `errors/integration/` (Errors-side proof) + 2 in `src/app.validation-audit.spec.ts` (application level). |

### Quick start (3 steps)

```ts
// 1) AppModule (composition root) — import once, plainly. Nothing else imports ValidationModule.
@Module({ imports: [/* …other infrastructure… */ ErrorsModule, ValidationModule] })
export class AppModule {}

// 2) A domain module owns its schema; the DTO class IS the registration.
import { z } from 'zod';
import { createZodDto } from '../infrastructure/validation';
export const CreatePostSchema = z.object({
  title: z.string().min(1).max(200),
  body: z.string().min(1),
  tags: z.array(z.string()).max(20).default([]),
});
export class CreatePostDto extends createZodDto(CreatePostSchema) {}

// 3) Use the DTO as the parameter type. That's all. (Value import of the class — see §9 / E-V7!)
@Post() create(@Body() dto: CreatePostDto) { /* dto is validated, defaulted, typed */ }
```

> Adjust the import path (`'../infrastructure/validation'`) to your project's alias/`baseUrl` style.

---

## 2. Design principles (the "why")

1. **One schema, every boundary (§3).** A shape is defined once by the domain that owns it. HTTP uses it through a DTO; a Queue
   handler uses the same schema object through `validate()`. There is no second copy to drift.
2. **Opt-in and deliberately narrow (§4).** The Pipe only touches parameters whose declared type is a `createZodDto()` class.
   Everything else (`string`, `number`, hand-written interfaces, `@Param('id') id: string`) passes through **untouched, by
   reference**. The Pipe never infers a schema for a type that didn't opt in.
3. **A raw `ZodError`, never wrapped (§8, anti-pattern #1).** Wrapping it in Errors' `ValidationError` would require Validation to
   import Errors — a forbidden lateral Layer 1 dependency. Errors recognizes `instanceof ZodError` structurally instead.
4. **Zero dependencies (§2).** The module is a leaf. `validation.tokens.ts` is empty because there is nothing to inject.
5. **Shape only (§7, anti-pattern #4).** No stripping, escaping or sanitizing; no size limits (those are HTTP's). `z.string()`
   accepting `<script>` is correct — sanitization depends on what the string *becomes*.
6. **Silent (anti-pattern #8).** Nothing is logged here. Errors' filter logs every caught exception exactly once.
7. **Uniform (§6).** The Pipe never branches on `body | query | param | custom`. Transport quirks (query strings are strings)
   are the **schema author's** job (`z.coerce.number()`, enum+transform), not the Pipe's.

---

## 3. Architecture

### 3.1 Position and dependency rules

```
Layer 0  Config · Tracing · Logger
Layer 1  HTTP · Validation · Security · API Infrastructure · Errors      <- Validation lives here
Layer 2  Database · Redis · Cache · Storage
Layer 3  Queue · Events · Idempotency · Resilience
Layer 4  Realtime · Media · Notifications
```

- Modules depend only on lower layers, or same-layer siblings through **framework tokens or plain function exports** — never by
  importing each other's modules.
- **Validation ⇄ Errors communicate through exactly one thing:** the `ZodError` class from the `zod` package. Validation throws
  it; Errors' `ErrorMapper` (*Errors spec §7, case 3*) recognizes it with `instanceof ZodError`. Neither imports the other.
- The Pipe attaches to HTTP's pipeline through `APP_PIPE`, the same mechanism HTTP and Errors use for their own attachments.

### 3.2 HTTP request flow

```
request
  └─ … Guards … (before-handler Interceptors)
       └─ [ APP_PIPE ]  ZodValidationPipe.transform(value, metadata)
            ├─ metadata.metatype is NOT a createZodDto() class  ──►  return value untouched
            └─ metatype.isZodDto === true  ──►  metatype.schema.parse(value)
                 ├─ ok    ──►  parsed plain object (defaults + transforms applied)  ──►  route handler
                 └─ fail  ──►  raw ZodError thrown
                                 └─ exception filters ──► Errors' GlobalExceptionFilter
                                      └─ ErrorMapper (case 3) ──► HTTP 400, code VALIDATION_ERROR
                                           └─ logged once at ERROR · counted once as category "validation"
```

### 3.3 The Pipe's decision table

| Parameter's declared type (what Nest puts in `metadata.metatype`) | Result |
|---|---|
| A class made by `createZodDto()` (or a subclass of one) | `schema.parse(value)` — parsed output, or raw `ZodError` |
| `String`, `Number`, `Boolean`, `Array`, `Date` | passed through, same reference |
| `Object` (what a hand-written `interface`/`type` reflects as) | passed through |
| `undefined` (no declared type) | passed through |
| A plain class that never opted in | passed through, however schema-like it looks |
| A class with a `schema` static but **no** `isZodDto` marker | passed through (never inferred) |
| A class whose `isZodDto` is falsy | passed through |

### 3.4 How the Pipe finds the schema

`@Body() dto: CreatePostDto` → TypeScript's `emitDecoratorMetadata` records `CreatePostDto` → Nest hands it to the Pipe as
`metadata.metatype` → the Pipe reads the static `isZodDto` and `schema`. No `Reflector`, no per-route decorator, no registry.
This is why two repo settings are load-bearing: **`experimentalDecorators` and `emitDecoratorMetadata` must be on**, and the DTO
class must reach the controller as a **value import** (see [§9, gotcha 1](#9-known-limitations--gotchas)).

---

## 4. File tree and responsibilities

```
src/infrastructure/validation/
├── index.ts                        The ONLY public surface (the §12 five + the E-V9/E-V10 + E-V13…E-V18 review additions).
├── validation.module.ts            @Module providing ZodValidationPipe under APP_PIPE. No forRoot/forFeature; not @Global.
├── validation.tokens.ts            Intentionally empty (`export {};`) — §12.
├── validate.ts                     validate(schema, data): plain function for Queue/Event boundaries — §9.
├── zod-error.ts                    isZodErrorLike() / summarizeZodIssues() — the one Zod-error contract — E-V18.
├── dto/
│   └── create-zod-dto.ts           createZodDto() + the ZodDto<T> interface — §4.
├── pipes/
│   └── zod-validation.pipe.ts      ZodValidationPipe — §4, §6, §8 (+ E-V8 idempotence, E-V11 schema-less guard).
├── schemas/
│   ├── query-schemas.ts            queryBoolean() / queryInt() — transport coercions done right — E-V10, E-V19.
│   └── primitives.ts               boundedArray() / isoDate() / isoDateTime() / text() — input-shape primitives — E-V15, E-V16, E-V17.
├── testing/
│   ├── route-input-audit.ts        findUnvalidatedRouteInputs() / assertRouteInputsValidated() / isValidationPipeRegistered() — CI audit — E-V9, E-V13, E-V14.
│   └── schema-policy-audit.ts      inspectSchemaBounds() / findUnboundedRouteSchemas() / assertRouteSchemasBounded() — principle 18 — E-V15.
└── (specs, colocated — they import NOTHING outside this folder, E-V20)
    ├── review-regressions.spec.ts  V-01 … V-03: pipe hardening, query helpers, route audit (26).
    ├── boundary.spec.ts            AST architectural contract, incl. the clock rule and the spec-import rule (49).
    ├── validate.spec.ts            validate() + Pipe↔validate parity (25).
    ├── validation.module.spec.ts   Real Nest+Express wiring, query strings, @UsePipes, E-V6 hazard (25).
    ├── zod-error.spec.ts           The Zod-error contract (18).
    ├── dto/create-zod-dto.spec.ts          Runtime behavior of createZodDto (8).
    ├── dto/create-zod-dto.types.spec.ts    Compile-time inference via the TS compiler API (12).
    ├── pipes/zod-validation.pipe.spec.ts   Pipe unit tests: failure path, scope, coercion, §5 capabilities (67).
    ├── schemas/primitives.spec.ts          boundedArray / isoDate / isoDateTime / text (76).
    ├── schemas/query-schemas.spec.ts       queryInt construction guards and -0 (7).
    ├── testing/route-input-audit.spec.ts   Pipe-registered check and the own-pipe rule (10).
    └── testing/schema-policy-audit.spec.ts Pinned Zod internals, every rule, the route-level audit (63).

src/infrastructure/errors/integration/
├── validation-pipe.integration.spec.ts     Validation ⇄ Errors end-to-end (13). Lives in errors/ — see §11.
└── validation-review.integration.spec.ts   V-04…V-06 (reflection cap, zod/v4, double pipe) + the E-V15–17 primitives through a real request (8).

src/app.validation-audit.spec.ts            (application level) boots AppModule: pipe registered, inputs validated, schemas bounded — the CI guard for E-V7/E-V9/E-V13/E-V15.
```

There is deliberately **no** `health/`, `metrics/`, config object, or schema library: Validation ships the *mechanism*; domain
modules own the business shapes.

---

## 5. API reference

All of them — the §12 five below and the review additions in §5.6–§5.10 — are imported from the module's public surface only:

```ts
import { createZodDto, validate, ZodValidationPipe, ValidationModule, type ZodDto } from '../infrastructure/validation';
```

### 5.1 `createZodDto(schema)`

```ts
function createZodDto<T extends ZodSchema>(schema: T): ZodDto<z.infer<T>>;
```

Returns a class carrying `schema` and `isZodDto = true` as **statics**. Statics are inherited by `extends`, so
`class CreatePostDto extends createZodDto(CreatePostSchema) {}` is the whole registration.

- **The DTO type is the schema's *output* type** (`z.infer`): a field with `.default()` is *required* on the DTO type, and a
  field with `.transform()` has the transform's result type (`publishedOnly` is `boolean`, not `'true' | 'false'`).
- **It is a type carrier, not an object model.** `new CreatePostDto()` yields an empty object and the Pipe never constructs one.
  What your handler receives is `schema.parse()`'s output: a **plain object** (not `instanceof CreatePostDto`).
- The schema is attached **by reference** — `CreatePostDto.schema === CreatePostSchema`.
- ⚠ A schema whose **top level** is a union (e.g. a bare `discriminatedUnion`) cannot be a DTO base class — see L1 in §9.

### 5.2 `ZodDto<T>` (type)

```ts
interface ZodDto<T = unknown> {
  new (): T;
  readonly schema: ZodType<T, ZodTypeDef, unknown>;   // input slot widened to `unknown` — Deviation D1
  readonly isZodDto: true;                            // the literal `true`, not `boolean`
}
```

### 5.3 `validate(schema, data)`

```ts
function validate<T>(schema: ZodType<T, ZodTypeDef, unknown>, data: unknown): T;
```

Plain function, **no DI**, exactly `schema.parse(data)`. For boundaries with no Nest request cycle (Queue job handlers, Event
consumers). Accepts *any* Zod schema, including a DTO's own: `validate(CreatePostDto.schema, data)`.

- Throws the **raw `ZodError`** — byte-for-byte the same `.issues` the Pipe would throw for the same input.
- The `ZodError` has **no `retryable` flag** by design (§9): a malformed payload won't become valid by retrying, so the Queue
  handler decides (typically: `instanceof ZodError` → non-retryable → dead-letter).
- **Synchronous by contract.** A schema with an async refinement/transform makes `.parse()` throw a *plain `Error`* (not a
  `ZodError`) — a programmer bug, correctly not mistaken for bad input.

### 5.4 `ZodValidationPipe`

A Nest `PipeTransform` with **no constructor** and no dependencies: `new ZodValidationPipe()` works.

```ts
transform(value: unknown, metadata: ArgumentMetadata): unknown
```

- **HTTP:** do nothing — `ValidationModule` registers it globally.
- **WebSocket gateways:** apply it yourself, per gateway: `@UsePipes(ZodValidationPipe)` (§7.7). `APP_PIPE` does **not** reach
  gateways (E-V1).
- **Never** put `@UsePipes(ZodValidationPipe)` on an HTTP handler (E-V6, §9).

### 5.5 `ValidationModule`

```ts
@Module({ providers: [{ provide: APP_PIPE, useClass: ZodValidationPipe }] })
export class ValidationModule {}
```

Plain `@Module()`: no `forRoot()`/`forFeature()` (nothing per-consumer to configure), not `@Global()` (exports nothing), `providers`
is its only metadata key. Import it **once**, in `AppModule`.

---

### 5.6 `queryBoolean()` / `queryInt()` (E-V10)

Transport coercion done once, correctly (spec §6 makes coercion the schema author's job; these are the two shapes authors get wrong):

```ts
const ListQuery = z.object({
  page:      queryInt({ min: 1, max: 1000, default: 1 }),   // '7' → 7 ; '', ' ', '0x10', '1e3', '1.5', 'Infinity', ['1','2'] → 400
  published: queryBoolean({ default: true }),                // 'true'/'false' → boolean ; anything else → 400
});
```

`queryBoolean()` is §6's `z.enum(['true','false']).transform(...)`; `z.coerce.boolean()` is banned because `'false'` is truthy.
`queryInt()` accepts **decimal integers only** (≤ 15 digits): `z.coerce.number()` is `Number(value)`, which turns `''` and `' '` into `0`, accepts hex and
exponents, and turns a repeated parameter (an array) into `NaN`. Cost: ≈ 7 µs vs ≈ 4 µs per parse for the coerce equivalent.

**E-V19 — misconfiguration fails at declaration, not on the first request.** `queryInt({ min: 1, default: 0 })` used to build fine and then make *every* request that omitted the parameter a 400. It now throws when the schema is declared (module load): a default outside `min`/`max`, `min > max`, a fractional or non-finite bound, or a default of more than 15 digits (a client could never send it). `'-0'` is returned as `0`, never `-0`. Leading zeros (`'007'`) are still accepted — published behaviour (principle 19).

### 5.7 `findUnvalidatedRouteInputs(app, options?)` / `assertRouteInputsValidated(app, options?)` (E-V9 — resolves E-V7)

The Pipe's narrow scope (§4) makes a forgotten DTO **invisible**: `@Body() b: SomeInterface`, `@Body() b: SomeClass` — and, from E-V7, a DTO imported with
`import type` (erased → `Object`) — are accepted with every field and every extra key, and nothing warns. The audit reads Nest's own route metadata and
reports every `@Body()` / whole-object `@Query()` / `@Param()` whose declared type is not a `createZodDto()` class and which has no pipe of its own.

```ts
const app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
await app.init();
assertRouteInputsValidated(app);                                   // throws once, listing every offender
assertRouteInputsValidated(app, { ignore: (f) => f.controller === 'StripeWebhookController' });   // accept one ON PURPOSE
findUnvalidatedRouteInputs(app, { includeNamedPrimitives: true }); // also @Param('id') id: string
```

Place **one** such test in the application's suite (`src/app.validation-audit.spec.ts` in this repo). It never calls a handler, never starts a server, never logs.

**E-V13 — it also proves the pipe is switched on.** Declared types say nothing about whether `ValidationModule` was ever imported: an application that forgot it (or lost it in a refactor) had a green audit while every invalid body reached its handler (reproduced: 201). `assertRouteInputsValidated` now also fails when no `ZodValidationPipe` is registered (`isValidationPipeRegistered(app)` — a provider of that class anywhere in the graph, which is what `ValidationModule`'s `APP_PIPE` registration is). Pass `{ requireGlobalPipe: false }` only for an application that wires the pipe some other way.

**E-V14 — an own `ZodValidationPipe` is not a decision.** The pipe acts only on `createZodDto()` classes, so `@Body(new ZodValidationPipe()) b: SomeInterface` validates nothing yet used to count as "handled". It is now reported (with a note saying why). Any OTHER own pipe (`ParseUUIDPipe`, `ParseArrayPipe`, a custom one) is still an explicit author decision and still accepted.

**Where it runs.** In the application's own test folder — never under `infrastructure/`. A test in a lower layer that imports `AppModule` is a lower-layer → higher-layer dependency (principle 10); this guide always said `src/app.validation-audit.spec.ts`, and the file now actually lives there (E-V20).

### 5.8 `boundedArray()` · `isoDate()` · `isoDateTime()` · `text()` (E-V15, E-V16, E-V17)

Four primitives where the obvious Zod spelling is **wrong for a public input**. Each wrong behaviour was reproduced before the primitive existed.

```ts
const Schema = z.object({
  items: boundedArray(ItemSchema, 100),         // an array of at most 100 items — oversized input is ONE `too_big`, no element is examined
  startsAt: isoDateTime(),                      // '2026-10-25T10:00:00Z' | '…+02:00'  → Date.   null, true, 0, '1', '2026-02-31T…', a zone-less time → 400
  birthDate: isoDate(),                         // '2026-10-25' → Date at 00:00:00 UTC.   '2026-02-31', '2025-02-29', '2026-2-3' → 400
  name: text({ max: 80 }),                      // single line, no control characters, REQUIRED cap
  notes: text({ max: 2000, multiline: true }),  // may also contain TAB / LF / CR
});
```

| Primitive | Replaces | What was wrong (measured / reproduced) |
|---|---|---|
| `boundedArray(item, max)` | `z.array(item).max(max)` and a bare `z.array(item)` | Zod 3 keeps parsing **every** element after the length check fails and builds an issue per bad one. Through the real Errors module and the real 1 MB body parser: ~47,000 invalid items stalled the event loop **~0.78 s** with no bound, **~0.66 s** with `.max(100)`, **~59 ms** with `boundedArray`. A valid 1 MB body costs ~0.26 s. Element errors keep their paths (`items.1.id`); `z.infer` **and** `z.input` keep the element types. |
| `isoDateTime()` / `isoDate()` | `z.coerce.date()` | It is `new Date(value)`: `null` → 1970-01-01, `true` → 1970-01-01T00:00:00.001Z, `'1'` → 2001-01-01, `'2026-02-31'` → **March 3**. These accept ISO 8601 only, require an explicit `Z`/offset on a time, and require the calendar day to exist — the same rule as API Infrastructure's filter coercion, so a body and a filter never disagree. A birth date has no instant: store it in a `DATE` column and read it back in UTC. |
| `text({ max })` | a bare `z.string()` for names, titles, codes, notes | `z.string()` accepts NUL and every control character. PostgreSQL cannot store NUL in text (a 500 at the database); CR/LF in a logged value forges log lines. It **rejects**, never rewrites (§7): the value you receive is byte-for-byte what was sent. Unicode normalisation, HTML and URL handling are **Security's** (architecture §3), deliberately not here. |

All four fail at **declaration** on a nonsensical argument (`boundedArray(x, -1)`, `text({ max: 0 })`, `text({ max: 5, min: 6 })`). None reads the clock (principle 20: they only parse the string given) and none uses `.parse()`, `try/catch`, `.trim()` or `.replace()` (`boundary.spec.ts`).

### 5.9 `isZodErrorLike()` · `summarizeZodIssues()` (E-V18)

```ts
if (isZodErrorLike(err)) log.warn({ issues: summarizeZodIssues(err) });   // ['items.[].id:invalid_string', '(root):invalid_type']
```

The ONE authoritative copy of the Zod-error contract. Errors, Queue and Idempotency each wrote a private copy of "is this a ZodError?" (`name === 'ZodError'` + an `issues` array — structural, so a duplicated `zod` package or an error from `zod/v4` still matches where `instanceof` would silently fail). `summarizeZodIssues` emits `path:code` only, up to 20 entries: `ZodError.message` is the JSON of every issue **including received values** (a 90,000-character input produced a 90,057-character message), so logging it writes request data — patient data, here — into the log pipeline. Array indexes collapse to `[]` so a request cannot explode log cardinality. The output format is identical to Queue's, so Queue can adopt it with no change in behaviour.

**Who may import it:** modules ABOVE Validation (Queue, Idempotency, Events, Realtime …). Errors is a same-layer sibling and may not (it keeps its own copy — lateral Layer-1 imports are forbidden in both directions). Validation itself still imports nobody.

### 5.10 The schema policy audit (E-V15)

Architecture principle 18: every unbounded collection on a public input needs an explicit capacity. `inspectSchemaBounds(schema)` checks ONE schema (a domain can unit-test its own DTO without booting anything); `findUnboundedRouteSchemas(app)` / `assertRouteSchemasBounded(app)` walk every DTO of the real application's routes (same discovery as §5.7).

| Rule | Trips on | Fix |
|---|---|---|
| `unbounded-array` | any array not built with `boundedArray()` — **a bare `.max()` does not count** (it still parses every element) | `boundedArray(item, max)` |
| `unbounded-string` | a string with no `max`/`length` and no fixed-width format (`uuid`, `ulid`, `cuid`, `cuid2`, `nanoid`, `ip`, `date`) | `.max(n)` or `text({ max })` |
| `unbounded-record` / `unbounded-collection` | `z.record()`, `z.map()`, `z.set()` without `.max()` | bound it another way, or allow it with a reason |
| `passthrough-object` | `.passthrough()` / `.catchall()` — unknown keys are kept (mass assignment) | drop it |
| `unbounded-any` | `z.any()` / `z.unknown()` | give it a shape |
| `recursive-schema` | `z.lazy()` — deep input can overflow the stack (a `RangeError`, i.e. a 500) | avoid, or allow with a reason |

Numbers are not reported (O(1)). Exceptions go through `allow: [{ reason, matches }]` and **a reason of fewer than 10 characters is refused** — an exception nobody can explain is a bug. The schemas built by this module's own primitives (`queryInt`, `isoDate`, `text`, `boundedArray`) never trip it, including after `.describe()`, `.optional()` or `.default()`. The walker reads Zod 3's `_def.typeName` structurally; `schema-policy-audit.spec.ts` pins every name and field it reads against the installed Zod (the same discipline as the route audit's Nest metadata keys).

The audit is the *schema* half of a two-part defence. The outer wall is the HTTP body-size limit (HTTP's, not Validation's — §7): with a 1 MB global limit one crafted request can still cost ~0.8 s of event loop against an unbounded array. Lower the global limit and raise it per route.

---

## 6. Behavior reference

### 6.1 What a successful parse returns

- A **fresh plain object** — the input is never mutated (a frozen input is fine).
- `.default()` values applied; `.transform()` / `z.coerce.*` results applied.
- **Unknown keys are dropped** (Zod's default object policy — not something the Pipe adds). Use `.strict()` / `.passthrough()`
  on the schema if you need different behavior.
- Strings pass **byte-for-byte unchanged** if they satisfy the schema (`<script>`, NULs, trailing spaces included).

### 6.2 What a client receives on failure (via the Errors module)

Validation throws; **Errors** renders. For `POST /posts` with `{ "body": "World" }`:

```http
HTTP/1.1 400 Bad Request
```
```json
{
  "code": "VALIDATION_ERROR",
  "message": "Validation failed",
  "details": [{ "path": "title", "message": "Required" }],
  "traceId": "…omitted entirely when there is none…"
}
```

- `details` has one entry per failing field, **all issues in one response** (not just the first).
- `path` is dotted: `author.id`, `tags.0`; a root-level failure (e.g. a missing/non-object body) is the empty string `""`.
- `message` wording is **Zod-version-specific** ("Required" is Zod 3 phrasing). Never match on it in code or tests — assert on
  `code` and `path`.
- A `ZodError` is classified as category **`validation`** — never `unknown` — so it doesn't pollute the "real uncaught bug" metric.
- It is **logged once**, at ERROR, by Errors' `GlobalExceptionFilter` (`'Unhandled exception'`, `{ code, status }`), and counted once.
  Validation itself logs nothing.
- Identical to the body of a hand-built `ValidationError` with equivalent field details (pinned by the integration test).

### 6.3 Query-string and param behavior (what was actually verified through real Express)

| Input | Result |
|---|---|
| `?publishedOnly=false` with enum+transform | boolean `false` |
| `?publishedOnly=true` | boolean `true` |
| no query string | every default applied |
| `?page=3&pageSize=50` with `z.coerce.number()` | real numbers `3`, `50` |
| `?pageSize=10000` (max 100) | **400** `too_big` — **never clamped** |
| `?page=0`, `?page=-1`, `?page=` (empty → 0) | **400** `too_small` |
| `?page=1.5`, `?page=abc` | **400** `invalid_type` |
| `?publishedOnly=yes` / `TRUE` / `1` / empty | **400** — non-canonical spellings are rejected, not guessed |
| `?publishedOnly=true&publishedOnly=false` (array) | **400** — not first-wins/last-wins |
| `@Param('id') id: string` | passed through, same string |
| `@Param() params: IdParamsDto` (DTO with `z.coerce.number()`) | `/42` → number `42`; `/abc` → **400** |

---

## 7. Use guide

### 7.0 Prerequisites

- `tsconfig.json`: `experimentalDecorators: true` and `emitDecoratorMetadata: true` (already set in this repo).
- Import Zod from the **root** entry: `import { z } from 'zod'` — never `zod/v4` (see [§8](#8-rules--anti-patterns), #14).
- `ErrorsModule` imported (for the 400 mapping) — Validation does not require it, but without it a `ZodError` becomes a 500.

### 7.1 Wire it

```ts
// app.module.ts — the composition root. Import once. No options.
@Module({ imports: [ErrorsModule, ValidationModule /* , …other infrastructure modules */] })
export class AppModule {}
```

Nothing else imports `ValidationModule`. Don't re-import it into feature modules.

### 7.2 Declare a schema and its DTO (in the *domain* module)

```ts
// posts/posts.dto.ts
import { z } from 'zod';
import { createZodDto } from '../infrastructure/validation';

export const CreatePostSchema = z.object({
  title: z.string().min(1).max(200),
  body: z.string().min(1),
  tags: z.array(z.string()).max(20).default([]),
});
export class CreatePostDto extends createZodDto(CreatePostSchema) {}
export type CreatePostInput = z.infer<typeof CreatePostSchema>;   // handy for services and queue payloads
```

Keep the schema `export`ed: a Queue handler or Event consumer will reuse **this object** (§7.6).

### 7.3 Use it in a controller

```ts
import { CreatePostDto } from './posts.dto';        // <- VALUE import. Never `import type` (E-V7).

@Controller('posts')
export class PostsController {
  @Post()
  create(@Body() dto: CreatePostDto) {
    // dto: { title: string; body: string; tags: string[] } — validated, defaults applied, plain object
    return this.posts.create(dto);
  }
}
```

### 7.4 Query strings and route params

Query strings and route params arrive as **strings**. The Pipe does not guess — you declare the conversion in the schema:

```ts
export const ListPostsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  // BOOLEANS: always enum + transform. NEVER z.coerce.boolean() — it is Boolean('false') === true.
  publishedOnly: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
});
export class ListPostsQueryDto extends createZodDto(ListPostsQuerySchema) {}

@Get() list(@Query() query: ListPostsQueryDto) { /* query.publishedOnly is a real boolean */ }
```

| Type | Pattern |
|---|---|
| number | `z.coerce.number().int().min(…).max(…)` |
| **boolean** | **`z.enum(['true','false']).transform(v => v === 'true')`** — `z.coerce.boolean()` is banned project-wide |
| date | `z.coerce.date()` (per field, narrowly) |
| range limits | declare `.min()/.max()` — out-of-range is **rejected, never clamped** |
| validated route param | `@Param() params: IdParamsDto` with `z.object({ id: z.coerce.number().int().min(1) })` |
| unvalidated route param | `@Param('id') id: string` — passes through untouched, by design |

### 7.5 Nested objects, cross-field rules, unions

All plain Zod — the Pipe adds no second vocabulary:

```ts
// nested object → error path "author.id"
const Schema = z.object({ author: z.object({ id: z.string().uuid(), displayName: z.string() }) });

// cross-field rule → error path "endDate"
const RangeSchema = z.object({ startDate: z.coerce.date(), endDate: z.coerce.date() }).superRefine((v, ctx) => {
  if (v.endDate <= v.startDate) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endDate'], message: 'must be after startDate' });
});

// discriminated union → MUST be nested under z.object() to be a DTO (limitation L1)
const PaymentSchema = z.object({
  payment: z.discriminatedUnion('type', [
    z.object({ type: z.literal('card'), last4: z.string().length(4) }),
    z.object({ type: z.literal('bank_transfer'), iban: z.string().min(5) }),
  ]),
});
export class PaymentDto extends createZodDto(PaymentSchema) {}
```

### 7.6 Queue / Event boundaries — `validate()`

No Nest request cycle there, so no Pipe. Reuse **the same schema object** the HTTP side uses:

```ts
import { validate } from '../infrastructure/validation';
import { CreatePostSchema } from './posts.dto';        // the same object the controller's DTO wraps
import { ZodError } from 'zod';

async function handleCreatePostJob(job: { data: unknown }) {
  try {
    const payload = validate(CreatePostSchema, job.data);   // throws a raw ZodError on bad data
    await posts.create(payload);
  } catch (e) {
    if (e instanceof ZodError) {
      // Malformed payloads never heal on retry → non-retryable (e.g. straight to the DLQ).
      // The ZodError carries no `retryable` flag by design; THIS handler makes the call (§9).
    }
    throw e;
  }
}
```

*(Illustrative — the Queue module isn't built yet; the contract it relies on is §9.)*

### 7.7 WebSocket gateways — per-gateway `@UsePipes`

`APP_PIPE` does **not** reach gateways (E-V1; verified against a real gateway on Nest 11.2.7). Apply the Pipe — the *same*
class, exported for exactly this — on each gateway, and pair it with Errors' `WsExceptionFilter` the same way:

```ts
import { UseFilters, UsePipes } from '@nestjs/common';
import { MessageBody, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import { ZodValidationPipe } from '../infrastructure/validation';
import { WsExceptionFilter } from '../infrastructure/errors';

@WebSocketGateway()
@UsePipes(ZodValidationPipe)
@UseFilters(WsExceptionFilter)
export class PostsGateway {
  @SubscribeMessage('create-post')
  handle(@MessageBody() dto: CreatePostDto) { /* validated */ }
}
```

Without `@UsePipes`, a handler typed `dto: CreatePostDto` **looks** validated and **is not** — an invalid payload reaches the
handler silently. `@nestjs/websockets` is not a dependency of this repo yet (it belongs to the Realtime module), so this snippet
was verified by the probe in `findings/ws-apppipe-probe.ts` (control cases B1/B2), not by an in-repo gateway test.

### 7.8 Testing your own DTOs

You never need Errors or a running app to test a DTO:

```ts
import { ZodError } from 'zod';
import { validate, ZodValidationPipe } from '../infrastructure/validation';

const pipe = new ZodValidationPipe();                       // no constructor args
const asBody = (value: unknown) => pipe.transform(value, { type: 'body', metatype: CreatePostDto });

it('applies defaults', () => {
  expect(asBody({ title: 'Hi', body: 'There' })).toEqual({ title: 'Hi', body: 'There', tags: [] });
});

it('rejects a missing title — assert on path/code, NEVER on message text', () => {
  let err: unknown;
  try { asBody({ body: 'There' }); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(ZodError);
  expect((err as ZodError).issues[0]).toMatchObject({ path: ['title'], code: 'invalid_type' });
});

it('the same schema works at a queue boundary', () => {
  expect(() => validate(CreatePostDto.schema, {})).toThrow(ZodError);
});
```

For an HTTP-level test, boot `Test.createTestingModule({ imports: [ValidationModule], controllers: [YourController] })`, add a
test-local `@Catch()` filter (or `ErrorsModule`) and use `supertest`. **Always include one invalid-input case per DTO-bearing
route** — it is the test that catches a silently disabled validation (E-V7).

### 7.9 Reading a `ZodError` in code

```ts
if (err instanceof ZodError) {
  for (const issue of err.issues) {
    issue.path;   // (string | number)[]  e.g. ['author', 'id'], ['tags', 0], []
    issue.code;   // 'invalid_type' | 'too_big' | 'too_small' | 'custom' | 'invalid_date' | 'invalid_union_discriminator' | …
  }
}
```

### 7.10 Cheat sheet

| I need to… | Do this |
|---|---|
| Validate an HTTP body | `class XDto extends createZodDto(XSchema) {}` → `@Body() dto: XDto` |
| Validate query params | schema with `z.coerce.number()` / enum+transform → `@Query() q: XQueryDto` |
| Parse a boolean from a query string | `z.enum(['true','false']).transform(v => v === 'true')` |
| Validate a route param | `@Param() p: IdParamsDto` (not `@Param('id') id: string`) |
| Validate a queue/event payload | `validate(XSchema, job.data)` |
| Validate a WebSocket message | `@UsePipes(ZodValidationPipe)` on the gateway + `@MessageBody() dto: XDto` |
| Skip validation for one param | declare it as a plain type (`string`, `interface`) — it passes through |
| Get the input type for a service | `type XInput = z.infer<typeof XSchema>` |
| Get a 400 with field errors | do nothing — Errors maps the raw `ZodError` for you |
| Limit request body size | **not here** — that is HTTP's guard |
| Sanitize HTML | **not here** — Security or the domain |

---

## 8. Rules & anti-patterns

| # | ❌ Don't | Why | ✅ Instead |
|---|---|---|---|
| 1 | Wrap a `ZodError` in `ValidationError` | Needs a forbidden Validation→Errors import; double-maps | Let it propagate raw — Errors handles it |
| 2 | Hand-written `interface` + manual runtime checks | Two sources of truth; passes through the Pipe unvalidated | Zod schema + `createZodDto()` |
| 3 | Duplicate a schema for HTTP and Queue | They drift | Export the schema; DTO wraps it, `validate()` uses it |
| 4 | Sanitize/strip/escape inside the Pipe | Shape ≠ safety; depends on where the string goes | Security module or the domain |
| 5 | Add a `validation.maxBodySize` Config field | Size limits are HTTP's | HTTP's body-size guard |
| 6 | Import any Layer 1 sibling into `validation/` | Breaks the zero-dependency rule | Framework tokens / `ZodError` structure only |
| 7 | Build a separate `WsZodValidationPipe` | One pipe only | Apply the *same* `ZodValidationPipe` with `@UsePipes` (amended) |
| 8 | Log validation failures in this module | Errors logs every caught exception once | Nothing |
| 9 | `z.coerce.boolean()` | `Boolean('false') === true` | enum + transform (boundary test enforces this) |
| 10 | `@UsePipes(ZodValidationPipe)` on an **HTTP** handler | Double-parse: breaks transform schemas, **dead route on every call** (E-V6) | WebSocket gateways only |
| 11 | A top-level union as a DTO (`createZodDto(z.discriminatedUnion(…))`) | TS2509 — a class base must be an object type (L1) | Nest it: `z.object({ x: z.discriminatedUnion(…) })` |
| 12 | Async refinements/transforms in a validated schema | `.parse()` is sync; throws a plain `Error`, not a `ZodError` | Do async checks in the service layer |
| 13 | `import type { SomeDto }` in a controller | Erased → `metatype` is `Object` → **validation silently off** (E-V7) | Normal value import of the DTO class |
| 14 | `import { z } from 'zod/v4'` for schemas | Different `ZodError` class → fails Errors' `instanceof` → a **500** | Root `'zod'` only |
| 15 | Assert on `ZodError` **message text** | Wording is version-specific | Assert on `issue.path` and `issue.code` |
| 16 | Rely on `new SomeDto()` / `instanceof SomeDto` for parsed data | The DTO is a type carrier; parse output is a plain object | Use the value as a plain object |
| 17 | `z.array(item).max(n)` on a public input | Zod 3 still parses every element, then reports `too_big`: a 1 MB body stalled the event loop ~0.66 s (E-V15) | `boundedArray(item, n)` |
| 18 | `z.coerce.date()` on an input | `null` → 1970, `'1'` → 2001, `'2026-02-31'` → March 3 (E-V16) | `isoDate()` / `isoDateTime()` |
| 19 | A bare `z.string()` for a name/title/code/note | Accepts NUL and control characters: a PostgreSQL error (500) and log forging (E-V17) | `text({ max })` |
| 20 | Test code in `validation/` that imports Errors, another module or `AppModule` | A module never depends on one after it — not even from a spec (principle 10, E-V20) | Put it in `errors/integration/` or `src/` |
| 21 | Copying `isZodErrorLike` into another module again | Four copies drift (E-V18) | Modules above Validation import it; Errors (same layer) keeps its one copy |

---

## 9. Known limitations & gotchas

1. **`import type` of a DTO silently disables validation (E-V7 — proposed).** *Verified:* with
   `import type { PostDto } from './dtos'`, `POST {}` returned **201** and reached the handler; `tsc` exited 0; nothing failed at
   runtime. A type-only import is erased, `emitDecoratorMetadata` emits `Object`, and the Pipe (by §4) passes `Object` through.
   Your Errors files already use `import type` for types, so the habit exists. Check that no lint rule (e.g.
   `consistent-type-imports` under `--fix`) rewrites DTO imports. **Mitigation (E-V9): the route-input audit (§5.7) fails the build when any `@Body()`/`@Query()` is not a Zod DTO — which also catches the erased `import type`. One negative-input HTTP test per DTO route remains good practice.**
2. **WebSocket gateways are not covered by `APP_PIPE` (E-V1 — accepted).** Root cause: `@nestjs/websockets` builds its pipes
   context with `new PipesContextCreator(container)` and no `ApplicationConfig`, so global pipes are never consulted. Apply
   `@UsePipes(ZodValidationPipe)` per gateway. Re-run `findings/ws-apppipe-probe.ts` on Nest upgrades.
3. **Double-parse on HTTP (E-V6 — hardened by E-V8).** `APP_PIPE` + `@UsePipes` on the same handler still runs the Pipe twice, but the
   second run now recognises a value the **same schema** just produced and returns it as is (a `WeakMap` keyed by schema — an object produced by one
   schema is still validated by a different one). Before E-V8 the §6 boolean shape failed on every request, defaults included. It is still redundant on HTTP.
4. **Top-level union can't be a DTO (L1 / E-V3 — accepted).** Nest it under `z.object()`. A test fails *on purpose* if this is
   ever lifted, so the limitation note gets removed.
5. **Type-level surprises (D1 / E-V2 — accepted).** The DTO type is the schema's **output**. `validate()`/`ZodDto.schema` accept
   a schema whose input ≠ output (the spec's literal `ZodSchema<T>` did not compile for `.default()`/`.transform()` schemas).
6. **`validate()` and the Pipe are synchronous** — an async refinement throws a plain `Error`, not a `ZodError`.
7. **Unknown keys are silently stripped** (Zod default). Not an error; use `.strict()` if you want rejection.
8. **Repeated query keys arrive as arrays** and are rejected by scalar schemas — by design, not first-wins.
9. **The raw `ZodError` is not an `AppError`** — no `httpStatus`/`retryable`/`category`. Anything outside HTTP must branch on
   `instanceof ZodError` itself.
10. **Zod copies / `zod/v4` (E-V12 — resolved in Errors).** Errors used to check only `instanceof ZodError` against root `'zod'`; an error from another copy of
    zod or from `zod/v4` fell into the Unknown case (`500`, logged at ERROR). The mapper now also recognises Zod's own contract (`name === 'ZodError'` + an
    `issues` array). Note `createZodDto()` is typed for Zod 3 schemas; `zod/v4` schemas work at runtime but need a cast.
11. **No real-gateway test in this repo** until the Realtime module adds `@nestjs/websockets`. When it does, **Realtime** owns the gateway audit (E-V21): a Validation audit of gateways would couple Validation to a higher layer. The behaviour is already proven (probe, Nest 11.2.7): a gateway without `@UsePipes(ZodValidationPipe)` hands an invalid payload to its handler; with it, the payload is rejected. A gateway missing `WsExceptionFilter` answers `Internal server error` and echoes the payload in `cause.data`.
12. **A bare `.max()` is not a bound (E-V15).** See §5.8 — use `boundedArray`. The schema policy audit (§5.10) fails on it.
13. **`z.coerce.date()` is `new Date(value)` (E-V16).** `boundary.spec.ts` bans only `z.coerce.boolean()` and only scans `validation/`; for **domain** schemas the date ban needs a lint rule (for example `no-restricted-syntax` on `z.coerce.date` and `z.coerce.boolean`) or review.
14. **Validation does not cap the request.** `boundedArray`/`text` bound ONE field; the whole body is capped by HTTP's body-size limit (default 1 MB at the moment — large for a JSON API of small objects). Keep the global limit low and raise it per route.
15. **The audits only see what Nest's metadata shows.** Parameters typed `Array` (`@Body() items: ItemDto[]`) are reported by the route audit (they are NOT validated); custom decorators, `@Headers()`, multipart and gateway handlers are outside both audits — validate them by hand and say so with `ignore`/`allow`.

---

## 10. Deviations & decisions log

| ID | What | Status | Where it lives |
|---|---|---|---|
| **D1 / E-V2** | `ZodSchema<T>` (§4, §9) → `ZodType<T, ZodTypeDef, unknown>`: the literal form fails TS2345 for §6's own query schema. Output type unchanged; call sites unchanged. | Accepted — spec §4/§9 to be updated | `validate.ts`, `dto/create-zod-dto.ts` |
| **L1 / E-V3** | Top-level `discriminatedUnion` can't be a DTO base (TS2509) | Accepted — note to §5 | `create-zod-dto.ts` header; pinned by a deliberate-failure test |
| **E-V1** | §11 false: `APP_PIPE` doesn't reach `@MessageBody()`. Option (a): export the Pipe, gateways use `@UsePipes` | Accepted — §11, §12, §15 #7 amended | `index.ts` export; Pipe JSDoc; `findings/ws-apppipe-probe.ts` |
| **E-V4** | `npm test` doesn't type-check specs (transpile-only under `isolatedModules`); `nest build` excludes specs | Accepted — add `tsc --noEmit -p tsconfig.json` to CI (all modules) | `FINDINGS.md`; compile-time tests via the TS API |
| **E-V5** | §14 "still `instanceof` the inferred type" → "structural equality at runtime, inferred type at compile time" | Accepted — §14 reworded | pipe spec + types spec (both kept) |
| **E-V6** | `@UsePipes` on an HTTP handler double-parses | Accepted | Pipe JSDoc + header; 7 hazard tests |
| **E-V7** | `import type` of a DTO silently disables validation | **Mitigated by E-V9** (the audit detects it: declared type `Object`) | `testing/route-input-audit.ts`; `FINDINGS.md` |
| **E-V8** | E-V6 hardened: a value already produced by the SAME schema is not parsed again (`WeakMap<output, schema>`) — the APP_PIPE + `@UsePipes` double parse no longer breaks transform schemas | Accepted — production review | `pipes/zod-validation.pipe.ts`; `validation.module.spec.ts` |
| **E-V9** | `findUnvalidatedRouteInputs` / `assertRouteInputsValidated`: CI audit for unvalidated route inputs. Public surface +2 functions +2 types | Accepted — production review (§12 amended) | `testing/route-input-audit.ts`; `boundary.spec.ts` |
| **E-V10** | `queryBoolean()` / `queryInt()`: correct query-string coercions (z.coerce.* are footguns). Public surface +2 | Accepted — production review (§12 amended) | `schemas/query-schemas.ts` |
| **E-V11** | A class marked `isZodDto` without a schema fails with a named `TypeError` instead of `Cannot read properties of undefined` | Accepted — production review | `pipes/zod-validation.pipe.ts` |
| **E-V12** | Errors mapper: ZodError recognised by contract (zod copies / `zod/v4`); per-issue message ≤ 200 chars (zod quotes the invalid input — 90 KB in → 90 KB out); symbol path keys | Accepted — cross-module, production review | `errors/mapping/error-mapper.service.ts` |
| **E-V13** | The route audit also proves the pipe is registered (`isValidationPipeRegistered`; `requireGlobalPipe`, default true). Was: green while `ValidationModule` was missing and every invalid body reached its handler | Accepted — second production review. **Tightening:** an application that wires the pipe some other way must pass `requireGlobalPipe: false` (a CI tool, not a runtime contract) | `testing/route-input-audit.ts`; `route-input-audit.spec.ts` |
| **E-V14** | An own `ZodValidationPipe` on a non-DTO type is reported; other own pipes remain explicit decisions | Accepted — second production review | `testing/route-input-audit.ts` |
| **E-V15** | `boundedArray()` + the schema policy audit (`inspectSchemaBounds`, `findUnboundedRouteSchemas`, `assertRouteSchemasBounded`). Evidence: 1 MB invalid body through the real Errors + body parser — 776 ms unbounded, 655 ms `.max(100)`, 59 ms `boundedArray`. Principle 18 | Accepted — second production review (surface +1 function, +3 audit functions, +5 types) | `schemas/primitives.ts`; `testing/schema-policy-audit.ts` |
| **E-V16** | `isoDate()` / `isoDateTime()` replace `z.coerce.date()`; same rule as API Infrastructure's filter coercion. `isoDate` yields UTC-midnight `Date` for parity with it | Accepted — second production review | `schemas/primitives.ts` |
| **E-V17** | `text({ max, min?, multiline? })`: rejects NUL / C0 controls / DEL (TAB LF CR allowed when `multiline`); never rewrites. Normalisation stays in Security | Accepted — second production review | `schemas/primitives.ts` |
| **E-V18** | `isZodErrorLike()` / `summarizeZodIssues()`: the one copy of the Zod-error contract (three private copies existed). Format identical to Queue's. Adoption by Queue/Idempotency is theirs to do; Errors cannot import it (same layer) | Accepted — second production review | `zod-error.ts` |
| **E-V19** | `queryInt`: construction-time validation of `min`/`max`/`default`; `'-0'` → `0`; its regex-bounded string is marked so the policy audit does not call it unbounded. Leading zeros still accepted (principle 19) | Accepted — second production review | `schemas/query-schemas.ts` |
| **E-V20** | Two specs depended UPWARD and were moved: V-04…V-06 (imported Errors, Config, Logger) → `errors/integration/validation-review.integration.spec.ts`; `app.validation-audit.spec.ts` (imported `AppModule`) → `src/` (where this guide always said it lived). `boundary.spec.ts` now enforces "no spec imports outside `validation/`" with a positive control | Accepted — principle 10 | `boundary.spec.ts` |
| **E-V21** | **Deliberately not built:** a gateway audit (Realtime owns its gateways; no gateway exists yet); Unicode normalisation / HTML / URL handling and a JSON-depth guard (Security, architecture §3 module 6); a body-size cap (HTTP) | Deferred by design — Validation must not know about higher layers | — |
| **E-V22** | **Open decision for the architecture owner:** three separate strict-coercion implementations exist (`queryInt`/`queryBoolean` here, pagination `positiveInt` and filter `coerce.ts` in API Infrastructure). API Infrastructure needs Config-driven (lazy) bounds `queryInt` cannot express, and as a same-layer sibling it may not import Validation. Consolidating them needs a home both may depend on (a `shared/` stateless helper). Not decided here; no lazy-bounds feature added (principle 4) | Open | — |
| **E-V23** | The pipe flags the `ZodError` it throws as **request-origin**: a non-enumerable `requestValidation = true` on the very instance Zod built (a plain string property: no import, no shared symbol). Reason: Errors must tell a client's bad input (400) from an application that failed to parse something internal (a defect, 500) — `schema.parse()` on an upstream response or a DB row throws the identical `ZodError`. The pipe is the one place that knows the value came from the request. To flag without a `try`/`catch` it calls `.safeParse()` and throws `result.error` (byte-for-byte what `.parse()` throws). `validate()` deliberately does **not** flag (Queue/Event boundaries). Errors' mapper keys on the flag ("Errors review F-01"); that side is in the Errors module and was not reviewed here. Boundary spec: `.parse()` only in `validate.ts`, `.safeParse()` only in the pipe | Accepted — Errors review F-01 | `pipes/zod-validation.pipe.ts`; `validate.ts`; `boundary.spec.ts` |
| *(token file)* | `validation.tokens.ts` contains `export {};` | Per spec owner (isolatedModules) — empirically not required on TS 5.9.3 | `validation.tokens.ts` |

---

## 11. Testing & architecture enforcement

### 11.1 Test inventory (second production review: 386 tests under `validation/`, + the Errors suites)

| Suite | Tests | Proves |
|---|---:|---|
| `validation/review-regressions.spec.ts` | 26 | V-01 … V-03: pipe hardening (E-V8, E-V11), `queryBoolean`/`queryInt` (E-V10), the route audit incl. pinning Nest's metadata constants (E-V9) and the own-pipe rule (E-V14) |
| `validation/boundary.spec.ts` | 49 | Architectural contract via TypeScript **AST** (never regex) — see §11.2 |
| `validation/pipes/zod-validation.pipe.spec.ts` | 67 | DTO validation, raw `ZodError`, narrow-scope passthrough, uniform across `metadata.type`, query coercion, §5 capabilities, shape-only, no constructor deps |
| `validation/validate.spec.ts` | 25 | `validate()` behavior; **byte-for-byte parity** of `ZodError.issues` between Pipe and `validate()` |
| `validation/validation.module.spec.ts` | 25 | Real Nest+Express: `APP_PIPE` wiring, real query strings, passthrough, a **no-module control**, public-index `@UsePipes`, E-V6/E-V8 |
| `validation/dto/create-zod-dto.spec.ts` | 8 | Statics, inheritance, one schema reference, type-carrier behavior |
| `validation/dto/create-zod-dto.types.spec.ts` | 12 | **Compile-time** inference, D1 regression, L1, Windows-path regression |
| `validation/schemas/primitives.spec.ts` | 76 | `boundedArray` (parity with `z.array`, the element schema is never run on an oversized array, types), `isoDateTime`/`isoDate` (accept/reject tables), `text`, declaration-time guards — E-V15/16/17 |
| `validation/schemas/query-schemas.spec.ts` | 7 | `queryInt` declaration guards, `-0`, unchanged published behaviour — E-V19 |
| `validation/zod-error.spec.ts` | 18 | The Zod-error contract: v3 / v4 / foreign copy, no received value in the summary, cardinality collapse, format parity with Queue — E-V18 |
| `validation/testing/route-input-audit.spec.ts` | 10 | The pipe-registered check (and the real failure it protects against), the own-pipe rule — E-V13/14 |
| `validation/testing/schema-policy-audit.spec.ts` | 63 | Zod internals pinned to the installed Zod, every rule trips on its smallest schema, nothing this module ships trips, route-level audit, `allow` needs a reason — E-V15 |
| `errors/integration/validation-pipe.integration.spec.ts` | 13 | Real `ErrorsModule`: 400 body shape, identical to a hand-built `ValidationError`, logged once, counted once as `validation`, `WsExceptionFilter` parity |
| `errors/integration/validation-review.integration.spec.ts` | 8 | V-04…V-06 (reflection cap, `zod/v4`, double pipe) + the new primitives through a real request: capped details, one `too_big` for a bounded array, `isoDateTime`/`text` rejections |
| `src/app.validation-audit.spec.ts` | 2 | Application level (needs your `AppModule`): pipe registered + inputs validated; no unbounded public schema |
| *(Errors' own `errors/boundary.spec.ts`)* | 9 | Unchanged; stays green with the `integration/` folder present |

### 11.2 What `boundary.spec.ts` enforces

- **Exact tree** (§13): eleven production files, no `health/`/`metrics/`.
- **Zero dependencies**: no relative import escaping `validation/` — **in production files AND in this module's own specs (E-V20)**; package imports limited to `@nestjs/common`, `@nestjs/core`,
  `zod` (bare entry); no `require()`/dynamic `import()`; no `process.env`. A positive control proves the detector trips on a sibling, a higher layer and the app root.
- **Tokens**: no `Symbol.for`, no `Symbol()` at all; `validation.tokens.ts` is exactly `export {};`.
- **Public surface**: *exactly* the list in §1 — the §12 five plus the review additions (each named in the test with its decision id); the type-only exports are pinned separately; no `export *`.
- **Raw `ZodError`**: no `try/catch`, no reference to `ValidationError`; `.parse()` called only by `validate()` and `.safeParse()` only by the Pipe (which throws `result.error` after flagging it, E-V23) — still exactly two validation entry points.
- **Silent & shape-only**: no `console`/Logger references; no `replace/trim/escape/sanitize` calls.
- **No clock (principle 20)**: no `Date.now()` and no argument-less `new Date()` — `new Date(value)` only PARSES, and the rule has a control proving it does not trip on that.
- **Shape**: exactly the classes `AugmentedZodDto`, `ValidationModule`, `ZodValidationPipe`; Pipe has no constructor/`@Inject`/`Reflector`; module is a plain `@Module({ providers })`, not `@Global`, no statics; uses `APP_PIPE`; the Pipe's class JSDoc carries the per-gateway and never-on-HTTP warnings.
- **`z.coerce.boolean()` banned** — scanned across production **and spec** files.
- **Positive controls**: every matcher is fed a snippet it *must* trip, so "no matches" can never mean "dead matcher".
- `*.spec.ts` files are excluded from the production scan (specs legitimately import `@nestjs/testing`, `supertest`, …).

### 11.3 Why the compile-time tests don't look like normal specs

`tsconfig.json` sets `isolatedModules: true`, so **ts-jest runs transpile-only** — a spec containing `const n: number = 'x'` *passes*;
and `tsconfig.build.json` excludes `*spec.ts`, so nothing else type-checks specs. A `const x: Dto = …` line in an ordinary spec
is therefore decoration. `create-zod-dto.types.spec.ts` instead holds TypeScript **source text** and type-checks it in memory with
the TS compiler API under the repo's own compiler options: correct fixtures must yield **zero** diagnostics; each deliberately
wrong fixture must yield its specific code (TS2322, TS2741, TS2353, TS2345, TS2509). That also proves the harness can fail.

**Windows lesson:** TypeScript hands compiler hosts forward-slash file names even on Windows, while `path.join()` yields
backslashes there. Virtual files must be keyed/looked up in TypeScript's form (`toPosix`). This shipped broken (10/10 failed on
Windows, invisible on Linux) and is now pinned by a regression test that builds the fixture directory with backslashes on any OS.

### 11.4 How the guards themselves were validated

Passing tests prove little on their own, so each guard was **mutation-tested**: a violation was injected into the real sources and
the matching test had to go red, then the files were restored byte-identical. Covered: sibling import, `try/catch`, `safeParse`, a
third `.parse()` site, `console`, `process.env`, sanitizing calls, `Symbol.for`/`Symbol()`, extra files/classes, `static forRoot`,
`@Global`, `require()`, widened exports, wrapped errors (unit **and** integration), dropped narrow-scope guard, forked `validate()`,
reverted D1, broken inference, removed export, type-only export, stripped JSDoc, and `z.coerce.boolean()` swapped into a schema.

**Second review (E-V13 … E-V20):** 15 regressions were injected one at a time into the real sources and each had to turn a specific suite red, then the file was restored: the audit no longer checking the pipe; an own `ZodValidationPipe` counting as handled again; `boundedArray` back to `z.array().max()`; `isoDateTime` back to `z.coerce.date()`; `isoDate` skipping the calendar check; `text()` allowing control characters; `queryInt` losing its declaration check; `queryInt` returning `-0`; the policy audit no longer reporting bare arrays / accepting any string; `isZodErrorLike` ignoring foreign copies; the summary leaking the message; production code reading the clock; production code importing `../errors`; a spec importing `../errors`. **15 of 15 caught.**

### 11.5 Adding a test for a new DTO

1. Pipe-level unit test (§7.8) — valid, defaults, each invalid case; assert `path`/`code`.
2. **One negative-input HTTP test per route** that uses the DTO (guards against E-V7).
3. If the schema reaches a Queue/Event, add a `validate(Schema, …)` test with the same invalid input and compare `issues`.
4. `expect(inspectSchemaBounds(MyDto.schema)).toEqual([])` — one line that fails when someone adds an unbounded array or string to the DTO (§5.10).

---

## 12. Verification procedure

Run in the **real repo**:

```bash
npm test -- src/infrastructure/validation/          # expect: 12 suites, 386 tests  (anchor the path: a bare `validation` also matches `cache.invalidation.spec.ts`)
npm test -- src/infrastructure/errors/               # expect: 10 suites, 133 tests
npm test -- src/app.validation-audit                 # needs your AppModule (and the infrastructure it boots, or overrides for it)
npm run lint -- src/infrastructure/validation       # NOTE: the script has --fix and a project-wide glob
npm run build                                       # nest build; specs excluded by tsconfig.build.json
tsc --noEmit -p tsconfig.json                       # the ONLY command that type-checks specs (add to CI — E-V4)
```

Sandbox results at last verification (26 Oct 2026, whole `infrastructure/` folder): Validation 386 tests, Errors 133 tests, all green; `tsc --noEmit` clean for this module; the whole-repo run had 180 suites green and 13 unrelated suites failing identically on the untouched original code (sandbox package issues). **Not run in the sandbox:** `app.validation-audit.spec.ts` against your real `AppModule` (verified against a stand-in), ESLint/Prettier with your real config, `nest build`.

Notes:
- **`npm run lint` rewrites files** (`--fix`, whole `src/`). Commit or stash first and review the diff.
- A `printWidth` mismatch will show up as Prettier formatting diffs; the sandbox assumed 120 (the real `.prettierrc` wasn't seen).
- A green sandbox is **not** a green repo: the Windows path bug passed everything in the sandbox.

---

## 13. Environment facts

| | |
|---|---|
| zod | **3.25.76** — root `'zod'` is the v3 API (`ZodSchema`, `ZodIssue` exist; message wording is v3) |
| NestJS | 11.x (verified on 11.2.7); `@nestjs/platform-express` → Express 5 (query parser yields arrays for repeated keys) |
| TypeScript | `^5.7.3` (verified on 5.9.3); `module`/`moduleResolution: nodenext`, `isolatedModules`, `emitDecoratorMetadata`, `experimentalDecorators`; **no umbrella `strict`** — individual flags only: `strictNullChecks`, `noImplicitAny`, `strictBindCallApply`, `noFallthroughCasesInSwitch` |
| Jest | 30 + ts-jest 29.4 — **transpile-only** because of `isolatedModules`; config is inline in `package.json` (`rootDir: src`, `testRegex .*\.spec\.ts$`) |
| Build | `nest build`, `tsconfig.build.json` excludes `**/*spec.ts` |
| Lint | `eslint "{src,apps,libs,test}/**/*.ts" --fix` |
| Not available in-repo | `@nestjs/websockets` (Realtime's dependency) |
| Never verified against | the real `eslint.config.mjs` / `.prettierrc` |

---

## 14. Changing the module safely

Before editing:
1. Re-read the relevant spec section and **this guide's §8–§10** — most "improvements" are listed anti-patterns.
2. Keep the public surface to the audited list (§1); any new export means updating the boundary test *and* the spec (§12).
3. **Dependency direction (principle 10):** this module imports nothing from the project and never a module after it in the layer order — and neither do its specs. A test that needs Errors goes in `errors/integration/`; one that needs `AppModule` goes in `src/`.

After editing, all of these must be green:
- `boundary.spec.ts` (it will tell you which invariant you broke)
- `npm test -- validation` · `npm run lint` · `npm run build` · `tsc --noEmit -p tsconfig.json`
- the Errors integration spec (the cross-module contract)

Guardrails:
- Don't add a dependency, a token, a `forRoot()`, logging, or a `try/catch` — each has a test that fails.
- If you change a signature, update `create-zod-dto.types.spec.ts` fixtures — they are the only thing that checks types.
- Mutation-test any new guard: break the invariant on purpose and confirm the test fails.
- Re-run `findings/ws-apppipe-probe.ts` when upgrading `@nestjs/*` (E-V1/E-V6 depend on Nest's WS internals).
- Test on **Windows** if you touch anything path-related.

---

## 15. Handoff brief for a new AI session

**Goal:** continue work without re-sending the whole project. Paste the block below as your first message, then attach
only what it lists.

**Always attach:** this guide (or just the block + [Appendix B](#appendix-b--verbatim-source)).
**If building another module, also attach:** that module's spec, `errors/index.ts`, `errors/boundary.spec.ts` and
`validation/boundary.spec.ts` (the AST-test templates), `package.json`, `tsconfig.json`.
**Do not need to attach:** the whole `src/`, the other modules' internals, or `validation-spec_v1.md` (unless changing the spec).

```text
PROJECT CONTEXT
NestJS 11 + TypeScript backend with a strict layered architecture. Infrastructure modules are built first, domains later.
Layers: 0 Config/Tracing/Logger · 1 HTTP/Validation/Security/API Infrastructure/Errors · 2 Database/Redis/Cache/Storage ·
3 Queue/Events/Idempotency/Resilience · 4 Realtime/Media/Notifications.
Already production-ready: Config, Tracing, Logger, Errors, HTTP, and now Validation.

NON-NEGOTIABLE RULES (every module)
1. Depend only on lower layers, or same-layer siblings via explicit ports/tokens.
2. NO lateral imports between Layer 1 siblings — use framework tokens (APP_PIPE, APP_FILTER…) or plain function exports.
3. Ports & adapters: every capability behind an interface.
4. Plain Symbol() tokens only; Symbol.for() forbidden.
5. One public surface: each module exposes exactly one index.ts.
6. Every module ships boundary.spec.ts: TypeScript-AST scans (never regex) of its own non-spec sources.
7. Zero business logic in infrastructure.
8. Exhaustive JSDoc headers explaining WHY, with spec § references; inline comments for design decisions.
Spec deviations are never silent: record them as SPEC-ERRATA entries (E-<module-letter><n>) with evidence.

VALIDATION MODULE (done) — src/infrastructure/validation/
Public surface: createZodDto, ZodDto (type), validate, ZodValidationPipe, ValidationModule. tokens file is `export {};`.
Depends on nothing but zod + @nestjs/common + @nestjs/core. Registers ZodValidationPipe via APP_PIPE (HTTP only).
The Pipe parses ONLY params typed as a createZodDto() class (statics: schema, isZodDto); everything else passes through.
Failure = raw ZodError via .parse(); never wrapped, never logged here. Errors' ErrorMapper recognizes `instanceof ZodError`
(400 / VALIDATION_ERROR / 'Validation failed' / details [{path, message}]). validate(schema, data) = plain fn for Queue/Event.
Query/param coercion is the SCHEMA's job; booleans = z.enum(['true','false']).transform(...) — z.coerce.boolean() is banned.

DECISIONS ALREADY MADE (do not relitigate)
- D1/E-V2: ZodSchema<T> -> ZodType<T, ZodTypeDef, unknown> (literal form fails TS2345 for .default()/.transform() schemas).
- L1/E-V3: top-level discriminatedUnion cannot be a DTO (TS2509); nest it under z.object().
- E-V1: APP_PIPE does NOT reach WebSocket @MessageBody() (Nest builds WS PipesContextCreator without ApplicationConfig).
  Remedy: ZodValidationPipe is exported; gateways use @UsePipes(ZodValidationPipe). No separate WsZodValidationPipe.
- E-V4: ts-jest is transpile-only (isolatedModules) -> spec type errors are invisible to `npm test`; CI must run
  `tsc --noEmit -p tsconfig.json`. Compile-time tests therefore use the TS compiler API on in-memory fixtures.
- E-V5: tests assert structural equality at runtime + inference at compile time (parse output is a plain object).
- E-V6: never @UsePipes(ZodValidationPipe) on an HTTP handler (double parse breaks transform schemas).
- E-V7 (PROPOSED, undecided): `import type { SomeDto }` silently disables validation (metatype becomes Object).

KNOWN PITFALLS (learned the hard way)
- TypeScript passes forward-slash filenames to compiler hosts even on Windows; key virtual files with toPosix().
- `npm run lint` has --fix over all of src/ and rewrites files; snapshot first and diff afterwards.
- Always mutation-test guards (inject the violation, confirm red, restore). Passing != proving.
- A green sandbox is not a green repo — never declare a module "closed" until the real repo's commands pass.
- Zod: import from root 'zod' only; zod/v4 has a different ZodError class and breaks Errors' instanceof check.
- Cross-module integration tests live in the module allowed to know both (e.g. errors/integration/), never in the leaf module.

VERIFICATION (run in the real repo; report actual output)
npm test -- validation · npm run lint -- src/infrastructure/validation · npm run build · tsc --noEmit -p tsconfig.json
Expected for Validation: 12 suites / 386 tests (+ Errors 10 suites / 133 tests).

OUTPUT FORMAT I WANT FOR NEW MODULES
Source files first, then tests; list of files created; exact commands + output; assumptions; any spec deviation (should be none).
```

---

## Appendix A — Spec section map

(As cited throughout this module's code. A bare `§` = Validation spec.)

| § | Topic |
|---|---|
| §2 | Zero dependencies |
| §3 | One schema, every boundary |
| §4 | `ZodValidationPipe` + `createZodDto`; narrow scope; no constructor dependencies |
| §5 | Zod capabilities pass through (nested, refinements, discriminated unions) |
| §6 | Query/param coercion; hard rules (no `z.coerce.boolean()`, never clamp); uniform across `metadata.type` |
| §7 | Shape only; size limits belong to HTTP |
| §8 | Failure path: raw `ZodError`, never wrapped |
| §9 | `validate()` for Queue/Event boundaries |
| §10 | `ValidationModule`, `APP_PIPE`, no `forRoot` |
| §11 | WebSocket behavior — **claim proved false (E-V1)** |
| §12 | Public surface; empty tokens file |
| §13 | File structure |
| §14 | Required tests |
| §15 | Anti-patterns (#1–#8) |
| App. A | Example `CreatePostSchema` / query schema / DTO |

---

## Appendix B — Verbatim source

The production source as of E-V23 (11 files, 1037 lines). Generated from the actual files — not retyped.

### `src/infrastructure/validation/index.ts`

```ts
/**
 * validation/index.ts — the ONLY public surface of the Validation module (§12),
 * mirroring config/, tracing/, logger/ and errors/ index.ts. Everything else is
 * unreachable from outside `validation/`, enforced by the same ESLint boundary
 * rule every other module uses.
 *
 * `ZodValidationPipe` IS exported (E-V1, accepted): `APP_PIPE` does not reach WebSocket
 * gateways, so each gateway applies it with `@UsePipes(ZodValidationPipe)`, exactly as
 * Errors' `WsExceptionFilter` is applied. HTTP handlers must never do this (E-V6) —
 * `APP_PIPE` already covers them, and a double parse breaks transform schemas.
 *
 * Added by the production review (E-V8 … E-V12, see the guide's decision log):
 *  - `queryBoolean()` / `queryInt()` — the two query-string coercions authors get wrong (§6);
 *  - `findUnvalidatedRouteInputs()` / `assertRouteInputsValidated()` — a CI audit that fails when a
 *    handler takes a `@Body()` / whole-object `@Query()` that is not a `createZodDto()` class (the Pipe's
 *    narrow scope makes that mistake otherwise invisible).
 *
 * Added by the second production review (E-V13 … E-V19, see the guide's decision log):
 *  - `boundedArray()` / `isoDate()` / `isoDateTime()` / `text()` — the four input-shape primitives whose obvious Zod
 *    spelling is wrong for a public input (`z.array().max()` still parses every element, `z.coerce.date()` turns `null`
 *    into 1970 and Feb 31 into March 3, `z.string()` accepts NUL);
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
export { createZodDto } from './dto/create-zod-dto';
export type { ZodDto } from './dto/create-zod-dto';
export { validate } from './validate';
export { queryBoolean, queryInt } from './schemas/query-schemas';
export { boundedArray, isoDate, isoDateTime, text } from './schemas/primitives';
export { isZodErrorLike, summarizeZodIssues } from './zod-error';
export type { ZodErrorLike } from './zod-error';
export {
  findUnvalidatedRouteInputs,
  assertRouteInputsValidated,
  isValidationPipeRegistered,
} from './testing/route-input-audit';
export type {
  RouteInputAuditOptions,
  UnvalidatedRouteInput,
} from './testing/route-input-audit';
export {
  inspectSchemaBounds,
  findUnboundedRouteSchemas,
  assertRouteSchemasBounded,
} from './testing/schema-policy-audit';
export type {
  RouteSchemaFinding,
  SchemaBoundsFinding,
  SchemaPolicyAllowance,
  SchemaPolicyAuditOptions,
  SchemaPolicyRule,
} from './testing/schema-policy-audit';
export { ZodValidationPipe } from './pipes/zod-validation.pipe';
export { ValidationModule } from './validation.module';
```

### `src/infrastructure/validation/validation.module.ts`

```ts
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
 * ── Finding on spec §11 (SPEC-ERRATA E-V1) — accepted, remedy below ────
 * §11 claims `APP_PIPE`, unlike `APP_FILTER`, "applies uniformly" to WebSocket
 * `@MessageBody()` parameters, so no per-gateway registration is needed. Probed
 * on `@nestjs/websockets` / `@nestjs/core` 11.2.7 with a real socket.io client:
 * it does NOT. The pipe is never invoked for a gateway handler — a valid payload
 * arrives without its schema defaults applied, and an INVALID payload reaches the
 * handler unvalidated. The control (same pipe via `@UsePipes` on the gateway) validates
 * correctly, so the pipe is sound; only the global registration does not reach.
 * Root cause: `SocketModule` builds the WS context with
 * `new PipesContextCreator(container)` — no `ApplicationConfig` — and
 * `getGlobalMetadata()` returns `[]` when `!this.config`. It is the same shape of
 * construction that makes `APP_FILTER` miss gateways (Errors §9), which Errors
 * correctly documents; §11 assumed pipes differ and they do not.
 *
 * Resolution (spec owner, accepted): option (a). `ZodValidationPipe` is exported from
 * `index.ts`, and every WebSocket gateway applies it explicitly with
 * `@UsePipes(ZodValidationPipe)` — mirroring Errors' `WsExceptionFilter`. §12 and
 * §15 #7 are amended to match: it is the same class applied per-gateway, not a
 * separate `WsZodValidationPipe`. Registering `ValidationModule` still makes no
 * claim about gateways — it covers HTTP only. And the export is HTTP-hostile if
 * misused: never `@UsePipes` it on an HTTP handler (E-V6, see the Pipe's header).
 */
import { Module } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { ZodValidationPipe } from './pipes/zod-validation.pipe';

@Module({
  providers: [{ provide: APP_PIPE, useClass: ZodValidationPipe }],
})
export class ValidationModule {}
```

### `src/infrastructure/validation/validation.tokens.ts`

```ts
/**
 * DI tokens — Validation spec §12. Intentionally EMPTY.
 *
 * `ZodValidationPipe` (§4) takes no injected dependencies, and nothing else in
 * this module needs to be resolved through Nest's DI container. That is not an
 * oversight: this module has no dependencies to token at all (§2 — no Config, no
 * Tracing, no Logger, no Layer 1 sibling), so there is nothing a token could
 * name. Compare `errors.tokens.ts`, which exists because Errors has a mapper and
 * a metrics collector that OTHER modules resolve; Validation has neither.
 *
 * `export {}` is the one non-comment line, and it is not a token: under this
 * project's `isolatedModules: true` it makes the file an unambiguous ES module
 * rather than a global script, so it can never leak declarations into the global
 * scope or be mis-resolved by a bundler. (On the TypeScript in use a comment-only
 * file also compiles, so this is belt-and-braces, not a workaround.)
 * `boundary.spec.ts` asserts it stays exactly this — no `Symbol()`, no exports.
 */
export {};
```

### `src/infrastructure/validation/validate.ts`

```ts
/**
 * `validate()` — Validation spec §9. The plain-function counterpart of
 * `ZodValidationPipe` for boundaries that have no Nest request cycle: Queue job
 * handlers and Event consumers. Both need the same guarantee an HTTP endpoint
 * gets, from the very same schema object (§3) — never a redeclared copy
 * (§15 #3).
 *
 * WHY a plain function with no DI: the identical pattern as Tracing's
 * `getTraceContext()`, HTTP's `getRequestContext()` and Logger's
 * `enrichLogContext()` — a cross-cutting primitive with no reason to force a
 * constructor injection onto every call site. It also keeps this module's
 * zero-dependency promise (§2): nothing here can be resolved from a container
 * because nothing here needs to be.
 *
 * WHY `.parse()` and not `.safeParse()`: ONE failure contract. A failed
 * validation throws the raw `ZodError` Zod itself constructs, exactly as the
 * Pipe does (§8), so the HTTP path and this path cannot drift into two
 * validation code paths (§14's byte-for-byte parity test pins this). We do not
 * catch, wrap or log it (§8, §15 #1, #8).
 *
 * That raw `ZodError` is NOT an `AppError` and carries no `retryable` flag. This
 * is by design, not a gap (§9): a malformed payload will not become valid by
 * being retried, so Queue's own handler is responsible for treating a
 * `ZodError` at this boundary as non-retryable (straight to DLQ) by branching
 * on `instanceof ZodError` — this module invents no wrapper just to carry a boolean.
 *
 * NOT request-origin: unlike the Pipe, `validate()` does not flag the ZodError it throws (see the Pipe's
 * header, review F-01). Errors' mapper therefore reports a `validate()` failure that reaches an HTTP filter as
 * an application defect (500, logged at ERROR with the issues), never as a 400 — correct for a job payload or
 * an event, and the reason an HTTP handler must declare a `createZodDto()` DTO instead of calling `validate()`
 * on the request body.
 *
 * Synchronous by contract: a schema containing an async refinement/transform
 * makes `.parse()` throw a plain `Error` (NOT a `ZodError`) — Zod 3's "use
 * .parseAsync instead". That is a programmer error, and surfacing it as a
 * non-Zod throw is the correct signal (Errors' mapper files it under Unknown,
 * the "real bug" bucket). It is deliberately not papered over with a second,
 * async entry point — §9 specifies exactly one function.
 *
 * ── Deviation D1 (typing only) ─────────────────────────────────────────────
 * §9 writes `schema: ZodSchema<T>`, which pins Zod's input type to its output
 * type and fails to compile for schemas using `.default()`/`.transform()` (see
 * `dto/create-zod-dto.ts` for the full account). The input slot is widened to
 * `unknown`; `T` remains the OUTPUT type and every call site in the spec
 * (`validate(CreatePostSchema, job.data)`) is unchanged.
 */
import type { ZodType, ZodTypeDef } from 'zod';

export function validate<T>(
  schema: ZodType<T, ZodTypeDef, unknown>,
  data: unknown,
): T {
  return schema.parse(data);
}
```

### `src/infrastructure/validation/zod-error.ts`

```ts
/**
 * The Zod-error CONTRACT — recognise a `ZodError` and describe it without leaking the input that caused it.
 *
 * Validation throws a raw `ZodError` (§8) and never catches it. Whoever DOES catch one outside the HTTP request cycle
 * (a Queue consumer deciding "dead-letter, do not retry", an Idempotency key deciding "release") needs exactly two things,
 * and three modules had each written their own private copy: recognise the error, and log it safely. This is the one
 * authoritative copy (principle 11 — single ownership): Validation owns Zod, so it owns the contract on Zod's error.
 * Modules ABOVE Validation (Queue, Idempotency, Events, Realtime…) may import it; same-layer siblings (Errors) may not
 * and keep their own — this module imports nobody either way (§2).
 *
 * WHY structural and not `instanceof ZodError`: a duplicated `zod` package (two copies in `node_modules`) or an error
 * built by `zod/v4` makes `instanceof` silently false, and the failure would be filed as an Unknown 500 and retried
 * forever. `name === 'ZodError'` plus an `issues` array is identical across Zod 3 and 4.
 *
 * WHY a summary and not `error.message`: `ZodError.message` is the JSON of every issue, including the RECEIVED value
 * for enum/literal mismatches — a 90,000-character invalid input produced a 90,057-character message (verified). Logging
 * it writes request data (patient data, in a clinic platform) into the log pipeline. `summarizeZodIssues` emits
 * `path:code` only.
 *
 * Pure functions: no logging, no I/O, no clock, nothing caught.
 */

/** The structural shape of a Zod error — what `isZodErrorLike` proves and nothing more. */
export interface ZodErrorLike {
  readonly name: 'ZodError';
  readonly issues: ReadonlyArray<{ readonly path?: unknown; readonly code?: unknown }>;
}

/** True for a `ZodError` of ANY Zod copy or major version (Zod 3, Zod 4, a duplicated package). */
export function isZodErrorLike(error: unknown): error is ZodErrorLike {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { name?: unknown; issues?: unknown };
  return candidate.name === 'ZodError' && Array.isArray(candidate.issues);
}

/**
 * At most `max` entries of the form `path:code` — `items.[].id:invalid_string`, `(root):invalid_type`. Array indexes
 * collapse to `[]` (an index is request-controlled and unbounded, so it would explode log cardinality), and each path
 * segment and code is clipped to 40 characters. Never contains a received value or a message.
 */
export function summarizeZodIssues(error: ZodErrorLike, max = 20): string[] {
  return error.issues.slice(0, max).map((issue) => {
    const path = Array.isArray(issue.path)
      ? issue.path.map((segment: unknown) => (typeof segment === 'number' ? '[]' : String(segment).slice(0, 40))).join('.')
      : '';
    const code = typeof issue.code === 'string' ? issue.code.slice(0, 40) : 'invalid';
    return `${path === '' ? '(root)' : path}:${code}`;
  });
}
```

### `src/infrastructure/validation/dto/create-zod-dto.ts`

```ts
/**
 * `createZodDto()` and the `ZodDto` interface — Validation spec §4. This file is
 * the mechanism behind §3's "one schema, every boundary": a schema is defined
 * once (in whichever domain module owns the business shape) and this factory
 * turns it into a class Nest can see.
 *
 * WHY a class factory, not a decorator or a registry: Nest already resolves a
 * handler parameter's declared type (`@Body() dto: CreatePostDto`) into
 * `ArgumentMetadata.metatype`. A class that carries its schema as a STATIC
 * therefore needs no `Reflector`, no per-route decorator and no second place a
 * schema must be registered — `class CreatePostDto extends createZodDto(Schema) {}`
 * IS the registration (§4). `static` members are inherited through `extends`, so
 * the subclass is still recognized by `isZodDto` without redeclaring anything.
 *
 * The produced class is a TYPE CARRIER and a metatype marker — never a runtime
 * object model. `new CreatePostDto()` yields an empty object, and the Pipe
 * (§4) never constructs one: it returns `schema.parse()`'s own output, a plain
 * object. That is why `T` here is purely a compile-time claim about the parsed
 * shape (`z.infer`), and why returning the class typed as `ZodDto<z.infer<T>>` is sound for
 * its only use. No cast is needed — TypeScript accepts the class against the declared return
 * type, and `create-zod-dto.types.spec.ts` pins that the inference claim survives.
 *
 * ── Deviation D1 (typing only, no behavioral change) ─────────────────────────
 * §4 declares `schema: ZodSchema<T>`. In Zod 3 that alias is
 * `ZodType<T, ZodTypeDef, T>` — it pins the schema's INPUT type to its OUTPUT
 * type, which is false for any schema using `.default()`/`.transform()`/
 * `z.coerce.*` (i.e. §6's own `ListPostsQuerySchema`, whose `page` is
 * `number | undefined` going in and `number` coming out). Passing such a schema
 * to the sibling `validate()` with the literal signature fails to compile
 * (TS2345, verified against §6's example). The input slot is therefore widened to
 * `unknown`: `T` (the output type) is unchanged, and `.parse(value: unknown)` —
 * the only call the Pipe makes — is unaffected. Same widening in `validate.ts`.
 *
 * ── Known limitation L1 (spec-inherent, deliberately NOT worked around) ───────
 * `new (): T` plus `extends` means TypeScript requires `T` to be an object type.
 * A schema whose TOP level is a union — notably §5's `discriminatedUnion` — cannot
 * be a DTO base class (TS2509). Nest it one level down instead:
 * `z.object({ payment: z.discriminatedUnion(...) })`. Pinned by a compile-time
 * test so the behavior is documented rather than discovered.
 */
import type { z, ZodSchema, ZodType, ZodTypeDef } from 'zod';

export interface ZodDto<T = unknown> {
  new (): T;
  /** Output type `T` is what `.parse()` returns; the input slot is `unknown` — see Deviation D1. */
  readonly schema: ZodType<T, ZodTypeDef, unknown>;
  /** Literal `true` is the Pipe's sole recognition signal (§4) — never inferred from the type. */
  readonly isZodDto: true;
}

export function createZodDto<T extends ZodSchema>(
  schema: T,
): ZodDto<z.infer<T>> {
  class AugmentedZodDto {
    static readonly schema = schema;
    // `as const` keeps the literal `true` type, so `ZodDto['isZodDto']` is `true`, not `boolean`.
    static readonly isZodDto = true as const;
  }
  return AugmentedZodDto;
}
```

### `src/infrastructure/validation/pipes/zod-validation.pipe.ts`

```ts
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
 * EXPORTED from `index.ts` for exactly one reason (E-V1, accepted): WebSocket
 * gateways. Nest never consults the global `APP_PIPE` for a gateway's
 * `@MessageBody()` (see `validation.module.ts`), so a gateway must apply this very
 * class itself with `@UsePipes(ZodValidationPipe)` — the same pattern Errors uses
 * for `WsExceptionFilter`. It is the SAME class, not a second `WsZodValidationPipe`
 * (§15 #7 still stands).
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
import type { ZodDto } from '../dto/create-zod-dto';

/** output object → the schema that produced it (weak: never keeps a request's data alive). */
const producedBy = new WeakMap<object, unknown>();

/** WebSocket gateways MUST apply this explicitly via `@UsePipes(ZodValidationPipe)` (APP_PIPE does not reach them — E-V1); never on HTTP handlers, where APP_PIPE already applies and a second parse breaks transform schemas (E-V6). */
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

    if (typeof value === 'object' && value !== null && producedBy.get(value) === schema)
      return value; // already parsed by THIS schema (APP_PIPE + an explicit @UsePipes) — never parse an output again

    const result = schema.safeParse(value);
    if (!result.success) {
      // The ZodError Zod itself built, thrown as is (§8) — flagged as request-origin for Errors' mapper (see header).
      Object.defineProperty(result.error, 'requestValidation', { value: true, enumerable: false, configurable: true });
      throw result.error;
    }
    const parsed = result.data;
    if (typeof parsed === 'object' && parsed !== null) producedBy.set(parsed, schema);
    return parsed;
  }
}
```

### `src/infrastructure/validation/schemas/query-schemas.ts`

```ts
/**
 * Transport-coercion primitives for query strings and route params — Validation spec §6.
 *
 * Query strings and route params arrive as STRINGS, and spec §6 makes coercion the schema author's job.
 * The two shapes that authors keep getting wrong are provided here once, correctly, so that "the schema
 * author's job" is one line and cannot be written in the broken way:
 *
 *  - `queryBoolean()` is §6's mandated `z.enum(['true','false']).transform(...)`. The obvious alternative,
 *    `z.coerce.boolean()`, is `Boolean(value)`: the string `'false'` is truthy, so `?published=false`
 *    silently means TRUE (banned inside `validation/` by `boundary.spec.ts`; domain schemas need the same ban as a lint rule — the
 *    scan covers only this folder).
 *  - `queryInt()` accepts DECIMAL INTEGERS only. `z.coerce.number()` is `Number(value)`: `''` and `' '`
 *    become 0, `'0x10'` becomes 16, `'1e3'` becomes 1000, `'Infinity'` passes `.min()`; and a repeated
 *    parameter (`?page=1&page=2`) is an ARRAY, which `Number()` turns into NaN — a confusing message at best.
 *    Here every one of those is a clean 400.
 *
 * Mechanism, not business shape (§3): no limits are baked in beyond the ones the caller passes.
 */
import { z } from 'zod';
import { assertWholeNumber, markBoundedByConstruction } from './primitives';

const DECIMAL_INTEGER = /^-?\d{1,15}$/;

export function queryBoolean(options: { default?: boolean } = {}) {
  const base = z.enum(['true', 'false']);
  return (options.default === undefined ? base : base.default(options.default ? 'true' : 'false')).transform(
    (v) => v === 'true',
  );
}

/** The regex accepts at most 15 digits, so a default / bound beyond this could never be sent by a client. */
const LARGEST_QUERY_INT = 999_999_999_999_999;

export function queryInt(options: { min?: number; max?: number; default?: number } = {}) {
  // Fail at DECLARATION (module load), not on the first request: `queryInt({ min: 1, default: 0 })` used to make EVERY request
  // that omitted the parameter a 400, discovered only in production traffic.
  const { min, max, default: fallback } = options;
  if (min !== undefined) assertWholeNumber('queryInt: min', min);
  if (max !== undefined) assertWholeNumber('queryInt: max', max);
  if (min !== undefined && max !== undefined && min > max)
    throw new Error(`queryInt: min (${String(min)}) is greater than max (${String(max)})`);
  if (fallback !== undefined) {
    assertWholeNumber('queryInt: default', fallback);
    if (Math.abs(fallback) > LARGEST_QUERY_INT) throw new Error(`queryInt: default ${String(fallback)} has more than 15 digits`);
    if (min !== undefined && fallback < min) throw new Error(`queryInt: default ${String(fallback)} is below min ${String(min)}`);
    if (max !== undefined && fallback > max) throw new Error(`queryInt: default ${String(fallback)} is above max ${String(max)}`);
  }

  let range = z.number().int();
  if (min !== undefined) range = range.min(min);
  if (max !== undefined) range = range.max(max);
  // The regex bounds the string to 16 characters by construction — recorded so the schema policy audit does not call it unbounded.
  const parsed = markBoundedByConstruction(z.string().regex(DECIMAL_INTEGER, 'Expected a whole number'))
    .transform((digits) => Number(digits) + 0) // `+ 0` turns -0 into 0: '-0' must not reach a handler as negative zero
    .pipe(range);
  // `.default()` on a pipeline takes its INPUT type: an absent parameter is replaced by the string form of
  // the default, which then goes through the same checks (a plain ZodDefault — cheaper than z.preprocess).
  return fallback === undefined ? parsed : parsed.default(String(fallback));
}
```

### `src/infrastructure/validation/schemas/primitives.ts`

```ts
/**
 * Input-shape primitives — Validation spec §3 (mechanism, not business shape), §7 (shape/format only) and
 * architecture principle 18 (every unbounded collection has an explicit capacity and a defined overflow behaviour).
 *
 * Four primitives that every domain would otherwise rewrite — each one a place where the obvious Zod spelling is
 * WRONG for a public input (all four verified against the real Nest + Express + Errors stack, see the guide's E-V13…E-V16):
 *
 *  - `boundedArray(item, max)` — `z.array(Item).max(100)` still parses EVERY element and builds an issue for each
 *    invalid one before it reports `too_big`: a 1 MB body of ~47,000 invalid items stalled the event loop for ~0.66 s
 *    (0.78 s with no `.max()` at all). Here a cheap `z.array(z.unknown()).max(n)` runs first and the element schema is
 *    never touched when the array is too long (~59 ms for the same body). Output type and error paths are unchanged.
 *  - `isoDate()` / `isoDateTime()` — `z.coerce.date()` is `new Date(value)`: `null` becomes 1970-01-01, `true` becomes
 *    1970-01-01T00:00:00.001Z, `'1'` becomes 2001-01-01 and `'2026-02-31'` silently becomes March 3. These accept ISO 8601
 *    ONLY — a time must carry an explicit `Z` or offset, and the calendar day must exist (the same rule as the API
 *    Infrastructure module's filter coercion, so a body and a filter never disagree about what a date is).
 *  - `text({ max })` — `z.string()` accepts NUL and every other control character. PostgreSQL cannot store NUL in text
 *    (the write fails at the database, a 500), and CR/LF inside a logged value forges log lines. This REJECTS them; it
 *    never strips or rewrites anything (§7 — Validation ≠ sanitization). Unicode normalisation, HTML and URL handling
 *    are Security's (architecture §3 module 6), deliberately not here.
 *
 * Zero dependencies beyond `zod` (§2). No clock is read: `isoDate*()` only PARSE the string they are given (principle 20).
 * No `.parse()` / `try`/`catch` / `.trim()` / `.replace()` anywhere in here — `boundary.spec.ts` enforces all of it.
 */
import { z } from 'zod';

// ── construction-time guards ──────────────────────────────────────────────────────────────────────────────────────

/** Throws at MODULE LOAD (when the schema is declared), never on the first request — a misconfigured schema must fail the boot. */
export function assertWholeNumber(what: string, value: number, atLeast?: number): void {
  if (!Number.isInteger(value) || (atLeast !== undefined && value < atLeast))
    throw new Error(`${what} must be a whole number${atLeast !== undefined ? ` >= ${String(atLeast)}` : ''}, got ${String(value)}`);
}

// ── "bounded by construction" marker (read by testing/schema-policy-audit.ts) ─────────────────────────────────────

/** A string schema whose length is bounded by the SHAPE it accepts (a fixed-width regex) rather than by a `max` check. */
const boundedByConstruction = new WeakSet<object>();

/** Internal — marks a string schema as length-bounded by its own regex. Not exported from `index.ts`. */
export function markBoundedByConstruction<T extends object>(schema: T): T {
  boundedByConstruction.add(schema);
  return schema;
}

/** Internal — true when `markBoundedByConstruction` was applied to exactly this schema instance. */
export function isBoundedByConstruction(schema: unknown): boolean {
  return typeof schema === 'object' && schema !== null && boundedByConstruction.has(schema);
}

// ── boundedArray ──────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * An array of at most `max` elements, each validated by `item`. An array longer than `max` is rejected with ONE
 * `too_big` issue on the array's own path, before any element is examined.
 *
 * Typed as `ZodType<Output<item>[], ZodTypeDef, Input<item>[]>` so `z.infer` AND `z.input` keep the element types
 * (a bare `.pipe()` would type the input as `unknown[]`). The runtime shape — `ZodPipeline(ZodArray(ZodUnknown).max(n),
 * ZodArray(item))` — is what `schema-policy-audit` recognises.
 */
export function boundedArray<T extends z.ZodTypeAny>(
  item: T,
  max: number,
): z.ZodType<Array<z.output<T>>, z.ZodTypeDef, Array<z.input<T>>> {
  assertWholeNumber('boundedArray: max', max, 0);
  return z.array(z.unknown()).max(max).pipe(z.array(item)) as unknown as z.ZodType<
    Array<z.output<T>>,
    z.ZodTypeDef,
    Array<z.input<T>>
  >;
}

// ── isoDate / isoDateTime ─────────────────────────────────────────────────────────────────────────────────────────

const ISO_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

/** The UTC midnight of `value` when that calendar day EXISTS (2024-02-29 yes, 2026-02-31 no), else `undefined`. */
function utcCalendarDay(value: string): Date | undefined {
  const day = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== value ? undefined : day;
}

/**
 * A calendar date, `YYYY-MM-DD` exactly. Output: a `Date` at 00:00:00 UTC of that day (the value API Infrastructure's
 * filter coercion produces for a date-only input). Rejected: `null`, numbers, `'2026-2-3'`, `'2026-13-01'`, a day that
 * does not exist (`'2026-02-31'`, `'2025-02-29'`), and any string carrying a time.
 *
 * A birth date has no instant or time zone: store it in a `DATE` column (Prisma `@db.Date`) and read it back in UTC.
 */
export function isoDate() {
  return markBoundedByConstruction(z.string().regex(ISO_DATE, 'Expected a date as YYYY-MM-DD')).transform((value, ctx) => {
    const day = utcCalendarDay(value);
    if (day === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Not a real calendar date' });
      return z.NEVER;
    }
    return day;
  });
}

/**
 * An instant: ISO 8601 date-time with an EXPLICIT zone (`Z` or `±hh:mm`). Output: a `Date`. A time without a zone
 * (`'2026-10-25T10:00:00'`) is rejected — it would be interpreted in the SERVER's time zone, which is a bug, not an input.
 * Rejected: `null`, `true`, `0`, `'1'`, `''`, date-only strings, `'2026-02-31T10:00:00Z'`.
 */
export function isoDateTime() {
  return z
    .string()
    .max(64)
    .datetime({ offset: true, message: 'Expected an ISO 8601 date-time with a Z or UTC offset' })
    .transform((value, ctx) => {
      const instant = new Date(value);
      if (Number.isNaN(instant.getTime())) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Not a real instant' });
        return z.NEVER;
      }
      return instant;
    });
}

// ── text ──────────────────────────────────────────────────────────────────────────────────────────────────────────

// C0 controls and DEL — the same set API Infrastructure's filter coercion rejects. A multi-line field may keep TAB, LF, CR.
// eslint-disable-next-line no-control-regex
const SINGLE_LINE = /^[^\u0000-\u001F\u007F]*$/;
// eslint-disable-next-line no-control-regex
const MULTI_LINE = /^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]*$/;

/**
 * A string with a REQUIRED length cap that contains no control characters. `multiline: true` additionally allows TAB,
 * LF and CR (a free-text note); a name, title or code must stay single-line (the default).
 *
 * Rejects, never rewrites: the value you receive is byte-for-byte the value that was sent (§7).
 */
export function text(options: { max: number; min?: number; multiline?: boolean }) {
  assertWholeNumber('text: max', options.max, 1);
  if (options.min !== undefined) {
    assertWholeNumber('text: min', options.min, 0);
    if (options.min > options.max) throw new Error(`text: min (${String(options.min)}) is greater than max (${String(options.max)})`);
  }
  const sized = z.string().max(options.max);
  const withMin = options.min === undefined ? sized : sized.min(options.min);
  return withMin.regex(options.multiline === true ? MULTI_LINE : SINGLE_LINE, 'Must not contain control characters');
}
```

### `src/infrastructure/validation/testing/route-input-audit.ts`

```ts
/**
 * Route-input audit — finds handler parameters that reach the application UNVALIDATED.
 *
 * `ZodValidationPipe` validates a parameter only when its declared type is a `createZodDto()` class
 * (§4's deliberately narrow scope). The flip side, verified: `@Body() body: SomeInterface` or
 * `@Body() body: SomeClass` is accepted — every field, every type, every extra key — with NO warning of any
 * kind. A forgotten `createZodDto()` is therefore invisible in review, in tests, and in production.
 *
 * This audit makes it visible. It is a TEST/CI tool (like `tracing/testing/`, `config/testing/`): call it
 * from one e2e/unit test over the real application graph, and a handler that takes a `@Body()` or a
 * whole-object `@Query()`/`@Param()` that is not a Zod DTO fails the build:
 *
 * ```ts
 * const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
 * assertRouteInputsValidated(app);          // throws, listing every offender
 * ```
 *
 * A parameter counts as handled when its declared type IS a Zod DTO, or when the parameter carries its OWN
 * pipe (`@Body(new ParseArrayPipe(...))`, `@Param('id', ParseUUIDPipe)`) — that is an explicit decision by
 * the author. Named primitives (`@Param('id') id: string`) are only reported with `includeNamedPrimitives`.
 * The one exception (E-V14): an own `ZodValidationPipe` on a non-DTO type validates NOTHING — the pipe acts only on
 * `createZodDto()` classes — so `@Body(new ZodValidationPipe()) b: SomeInterface` is reported, with a note saying why.
 *
 * It ALSO proves the pipe is switched on (E-V13). Declared types alone say nothing about whether `ValidationModule` was
 * ever imported: an application that forgot it (or lost it in a refactor) had a green audit while every invalid body
 * returned 201 (reproduced). `assertRouteInputsValidated` therefore also fails when no `ZodValidationPipe` is registered
 * (`isValidationPipeRegistered`); pass `requireGlobalPipe: false` only for an application that wires the pipe some other way.
 *
 * Where it runs: the APPLICATION'S own test folder (e.g. `src/app.validation-audit.spec.ts`), never inside `infrastructure/` —
 * a test under a lower layer that imports `AppModule` is a lower-layer → higher-layer dependency (principle 10). This file only
 * needs the booted application it is handed, so it imports nothing above it.
 *
 * It reads Nest's own route metadata; it never calls a handler, never starts a server and never logs.
 */
import type { INestApplicationContext } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import type { ZodDto } from '../dto/create-zod-dto';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe';

// Nest's metadata keys and `RouteParamtypes` values. Pinned to Nest's own constants by a unit test
// (importing `@nestjs/common/constants` here would be a deep import into framework internals).
const ROUTE_ARGS_METADATA = '__routeArguments__';
const PATH_METADATA = 'path';
const DESIGN_PARAM_TYPES = 'design:paramtypes';
const BODY = 3;
const QUERY = 4;
const PARAM = 5;

const KIND_NAMES: Readonly<Record<number, 'body' | 'query' | 'param'>> = { [BODY]: 'body', [QUERY]: 'query', [PARAM]: 'param' };

export interface UnvalidatedRouteInput {
  controller: string;
  handler: string;
  /** Position of the parameter in the handler's signature. */
  index: number;
  source: 'body' | 'query' | 'param';
  /** `@Query('page')` / `@Param('id')` → the selected key; whole-object parameters have none. */
  key?: string;
  /** The parameter's declared type as Nest sees it (`Object` for an interface). */
  declaredType: string;
  /** Why this is a finding when the reason is not simply "not a DTO" (E-V14: an own ZodValidationPipe on a non-DTO type). */
  note?: string;
}

export interface RouteInputAuditOptions {
  /** Also report named primitive selectors such as `@Param('id') id: string`. Default false. */
  includeNamedPrimitives?: boolean;
  /** Return true to accept a specific finding on purpose (a webhook that verifies a signature, a raw upload). */
  ignore?: (finding: UnvalidatedRouteInput) => boolean;
  /** `assertRouteInputsValidated` also fails when no `ZodValidationPipe` is registered. Default true (E-V13). */
  requireGlobalPipe?: boolean;
}

interface ParamMetadata {
  index: number;
  data?: unknown;
  pipes?: unknown[];
}

const isZodDtoClass = (type: unknown): boolean =>
  typeof type === 'function' && (type as Partial<ZodDto>).isZodDto === true;

/** An own pipe that is (an instance of) THIS module's pipe — it adds nothing on a non-DTO type (E-V14). */
const isZodValidationPipe = (pipe: unknown): boolean => pipe === ZodValidationPipe || pipe instanceof ZodValidationPipe;

function methodNames(proto: object): string[] {
  const names = new Set<string>();
  for (let p: object | null = proto; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null)
    for (const n of Object.getOwnPropertyNames(p)) if (n !== 'constructor') names.add(n);
  return [...names];
}

/** One body / query / param parameter of one route handler, as Nest's metadata describes it. */
export interface RouteParam {
  controller: string;
  handler: string;
  index: number;
  source: 'body' | 'query' | 'param';
  /** The selected key for `@Query('page')` / `@Param('id')`; whole-object parameters have none. */
  key?: string;
  /** The parameter's declared type (`Object` for an interface, the class for a DTO). */
  declared: unknown;
  /** Pipes attached to this parameter alone (`@Body(new X())`). */
  pipes: unknown[];
}

/**
 * Every body / query / param parameter of every route of every controller, sorted. Internal to the audits (NOT exported from
 * `index.ts`): `findUnvalidatedRouteInputs` and `findUnboundedRouteSchemas` read the same graph through this one walker so
 * they can never disagree about what a route is.
 */
export function collectRouteParams(app: INestApplicationContext): RouteParam[] {
  const params: RouteParam[] = [];
  const modules = app.get(ModulesContainer, { strict: false });

  for (const module of modules.values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype as (new (...args: never[]) => object) | null;
      if (typeof controller !== 'function') continue;
      const proto = controller.prototype as Record<string, unknown>;

      for (const name of methodNames(proto)) {
        const handler = proto[name];
        if (typeof handler !== 'function' || Reflect.getMetadata(PATH_METADATA, handler) === undefined) continue; // not a route
        const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, name) as Record<string, ParamMetadata> | undefined;
        if (!args) continue;
        const types = (Reflect.getMetadata(DESIGN_PARAM_TYPES, proto, name) as unknown[] | undefined) ?? [];

        for (const [slot, meta] of Object.entries(args)) {
          const source = KIND_NAMES[Number(slot.split(':')[0])];
          if (source === undefined) continue; // @Req/@Res/@Headers/@Ip/custom decorators — not a validation surface
          const named = typeof meta.data === 'string' && meta.data.length > 0;
          params.push({
            controller: controller.name,
            handler: name,
            index: meta.index,
            source,
            ...(named ? { key: meta.data as string } : {}),
            declared: types[meta.index],
            pipes: Array.isArray(meta.pipes) ? meta.pipes : [],
          });
        }
      }
    }
  }
  return params.sort((a, b) => `${a.controller}.${a.handler}.${a.index}`.localeCompare(`${b.controller}.${b.handler}.${b.index}`));
}

/**
 * True when a `ZodValidationPipe` is registered anywhere in the application's provider graph — which is exactly what
 * `ValidationModule` does through `APP_PIPE`. False means NO handler parameter is being validated at all, whatever its type.
 */
export function isValidationPipeRegistered(app: INestApplicationContext): boolean {
  const modules = app.get(ModulesContainer, { strict: false });
  for (const module of modules.values())
    for (const wrapper of module.providers.values())
      if (wrapper.metatype === ZodValidationPipe || wrapper.instance instanceof ZodValidationPipe) return true;
  return false;
}

export function findUnvalidatedRouteInputs(
  app: INestApplicationContext,
  options: RouteInputAuditOptions = {},
): UnvalidatedRouteInput[] {
  const findings: UnvalidatedRouteInput[] = [];
  for (const param of collectRouteParams(app)) {
    const named = param.key !== undefined;
    if (isZodDtoClass(param.declared)) continue;
    // A pipe OTHER than ours is an explicit decision by the author (ParseUUIDPipe, ParseArrayPipe…). Ours does nothing here.
    const hasOtherPipe = param.pipes.some((pipe) => !isZodValidationPipe(pipe));
    if (hasOtherPipe) continue;
    if (named && !options.includeNamedPrimitives) continue;
    const finding: UnvalidatedRouteInput = {
      controller: param.controller,
      handler: param.handler,
      index: param.index,
      source: param.source,
      ...(named ? { key: param.key } : {}),
      declaredType: typeof param.declared === 'function' ? param.declared.name || 'anonymous' : 'unknown',
      ...(param.pipes.length > 0 ? { note: 'it carries its own ZodValidationPipe, which only validates createZodDto() classes' } : {}),
    };
    if (!options.ignore?.(finding)) findings.push(finding);
  }
  return findings;
}

/** Throws one Error listing every problem — the shape a CI failure should have. */
export function assertRouteInputsValidated(app: INestApplicationContext, options: RouteInputAuditOptions = {}): void {
  const problems: string[] = [];
  if (options.requireGlobalPipe !== false && !isValidationPipeRegistered(app))
    problems.push(
      'No ZodValidationPipe is registered: NOTHING is being validated, whatever the parameter types say. Import ValidationModule in AppModule (it registers the pipe through APP_PIPE).',
    );
  const findings = findUnvalidatedRouteInputs(app, options);
  if (findings.length > 0) {
    const lines = findings.map(
      (f) =>
        `  ${f.controller}.${f.handler}() parameter #${f.index} @${f.source[0].toUpperCase()}${f.source.slice(1)}(${f.key ? `'${f.key}'` : ''}) is typed ${f.declaredType} — not a createZodDto() class${f.note ? ` (${f.note})` : ''}`,
    );
    problems.push(`${findings.length} route input(s) reach the application unvalidated:\n${lines.join('\n')}`);
  }
  if (problems.length > 0) throw new Error(problems.join('\n\n'));
}
```

### `src/infrastructure/validation/testing/schema-policy-audit.ts`

```ts
/**
 * Schema policy audit — finds public-input schemas that let ONE request make the server do unbounded work.
 *
 * Architecture principle 18: every unbounded or potentially unbounded runtime collection MUST have an explicit capacity
 * and a defined overflow behaviour. A request body is exactly that — and Zod 3 parses all of it before it says no.
 * Measured through the real Errors module and the real 1 MB body parser: one crafted request against a schema holding
 * an unbounded array stalled the event loop for ~0.78 s, `.max(100)` alone still cost ~0.66 s (Zod keeps parsing every
 * element after the length check fails), and `boundedArray()` cost ~59 ms (E-V15). The HTTP body-size limit is the outer
 * wall; this audit is how a schema earns the right to sit behind it.
 *
 * It is a TEST/CI tool like `route-input-audit.ts` (same discovery: it walks the DTOs of the real application's routes),
 * and it never calls a handler, starts a server or logs. It can also be pointed at ONE schema with `inspectSchemaBounds`,
 * so a domain can unit-test its own DTO without booting the application.
 *
 * What it reports (`rule`):
 *  - `unbounded-array`      an array not built with `boundedArray()` (a bare `.max()` is NOT enough — see above)
 *  - `unbounded-string`     a string with no `max`/`length` check and no fixed-width format (`uuid`, `ulid`, `date`, …)
 *  - `unbounded-record`     `z.record()` — the key count cannot be capped cheaply
 *  - `unbounded-collection` `z.map()`, or `z.set()` without `.max()`
 *  - `passthrough-object`   `.passthrough()` / `.catchall()` — unknown keys are kept (mass assignment)
 *  - `unbounded-any`        `z.any()` / `z.unknown()` — accepts anything, parses nothing
 *  - `recursive-schema`     `z.lazy()` — a deeply nested input can overflow the stack (a RangeError, not a ZodError: a 500)
 *
 * It does NOT report numbers (a number is O(1)) and it never rewrites a schema. Anything the domain decides to accept on
 * purpose goes through `allow`, and every allowance REQUIRES a written reason — an exception nobody can explain is a bug.
 *
 * Zod 3 internals (`_def.typeName`) are read structurally, by name, and pinned by `schema-policy-audit.spec.ts` against the real
 * installed Zod, exactly as `route-input-audit.ts` pins Nest's metadata keys.
 */
import type { INestApplicationContext } from '@nestjs/common';
import type { ZodDto } from '../dto/create-zod-dto';
import { isBoundedByConstruction } from '../schemas/primitives';
import { collectRouteParams } from './route-input-audit';

export type SchemaPolicyRule =
  | 'unbounded-array'
  | 'unbounded-string'
  | 'unbounded-record'
  | 'unbounded-collection'
  | 'passthrough-object'
  | 'unbounded-any'
  | 'recursive-schema';

/** One problem inside ONE schema — `path` is dotted, with `[]` for array elements and `{}` for record values. */
export interface SchemaBoundsFinding {
  path: string;
  rule: SchemaPolicyRule;
}

/** One problem inside the schema of one DTO class, and the routes that use that DTO. */
export interface RouteSchemaFinding extends SchemaBoundsFinding {
  dto: string;
  routes: string[];
}

/** An accepted exception. `reason` is mandatory and must say WHY this input may be unbounded. */
export interface SchemaPolicyAllowance {
  reason: string;
  matches: (finding: RouteSchemaFinding) => boolean;
}

export interface SchemaPolicyAuditOptions {
  allow?: readonly SchemaPolicyAllowance[];
}

const HINTS: Readonly<Record<SchemaPolicyRule, string>> = {
  'unbounded-array': "use boundedArray(item, max) — a bare .max() still parses every element",
  'unbounded-string': 'add .max(n), or use text({ max }) / a fixed-width format such as .uuid()',
  'unbounded-record': 'a record has no key limit — bound it another way or allow it with a reason',
  'unbounded-collection': 'a Map has no size limit; give a Set .max(n) — or allow it with a reason',
  'passthrough-object': 'unknown keys are kept — remove .passthrough() / .catchall()',
  'unbounded-any': 'z.any() / z.unknown() accepts anything — give it a shape',
  'recursive-schema': 'a deeply nested input can overflow the stack (a 500) — avoid z.lazy() on a public input or allow it with a reason',
};

/** String checks that bound the length by themselves: an explicit cap, or a fixed-width format. */
const BOUNDING_STRING_CHECKS = new Set(['max', 'length', 'uuid', 'ulid', 'cuid', 'cuid2', 'nanoid', 'ip', 'date']);

type AnyDef = Record<string, unknown> & { typeName?: string };
const defOf = (schema: unknown): AnyDef | undefined =>
  typeof schema === 'object' && schema !== null ? ((schema as { _def?: AnyDef })._def ?? undefined) : undefined;
const typeNameOf = (schema: unknown): string | undefined => defOf(schema)?.typeName;

/** `ZodPipeline(ZodArray(ZodUnknown).max(n), ZodArray(item))` — the shape `boundedArray()` builds, recognised structurally. */
function boundedArrayElement(def: AnyDef): unknown {
  const input = defOf(def.in);
  const output = defOf(def.out);
  if (input?.typeName !== 'ZodArray' || output?.typeName !== 'ZodArray') return undefined;
  if (typeNameOf(input.type) !== 'ZodUnknown' || input.maxLength === null || input.maxLength === undefined) return undefined;
  return output.type;
}

const join = (path: string, segment: string): string => (path === '' ? segment : `${path}.${segment}`);

/** Every policy violation inside ONE schema. Pure; never throws; terminates on any finite schema graph. */
export function inspectSchemaBounds(schema: unknown): SchemaBoundsFinding[] {
  const found = new Map<string, SchemaBoundsFinding>();
  const active = new Set<object>(); // schemas on the CURRENT descent only: a shared schema is reported at every path that uses it
  const report = (path: string, rule: SchemaPolicyRule): void => {
    found.set(`${path}\u0000${rule}`, { path: path === '' ? '(root)' : path, rule });
  };

  const visit = (node: unknown, path: string): void => {
    const def = defOf(node);
    if (def === undefined || active.has(node as object)) return;
    active.add(node as object);

    switch (def.typeName) {
      case 'ZodObject': {
        if (def.unknownKeys === 'passthrough') report(path, 'passthrough-object');
        if (typeNameOf(def.catchall) !== undefined && typeNameOf(def.catchall) !== 'ZodNever') {
          report(path, 'passthrough-object');
          visit(def.catchall, join(path, '*'));
        }
        const shape = (typeof def.shape === 'function' ? (def.shape as () => unknown)() : def.shape) as Record<string, unknown> | undefined;
        for (const [key, child] of Object.entries(shape ?? {})) visit(child, join(path, key));
        break;
      }
      case 'ZodArray':
        report(path, 'unbounded-array');
        visit(def.type, `${path}[]`);
        break;
      case 'ZodPipeline': {
        const element = boundedArrayElement(def);
        if (element !== undefined) visit(element, `${path}[]`); // a bounded array: only its elements remain to be checked
        else {
          visit(def.in, path);
          visit(def.out, path);
        }
        break;
      }
      case 'ZodString': {
        const checks = Array.isArray(def.checks) ? (def.checks as Array<{ kind?: string }>) : [];
        if (!isBoundedByConstruction(node) && !checks.some((c) => c.kind !== undefined && BOUNDING_STRING_CHECKS.has(c.kind)))
          report(path, 'unbounded-string');
        break;
      }
      case 'ZodRecord':
        report(path, 'unbounded-record');
        visit(def.valueType, `${path}{}`);
        break;
      case 'ZodMap':
        report(path, 'unbounded-collection');
        visit(def.valueType, `${path}{}`);
        break;
      case 'ZodSet':
        if (def.maxSize === null || def.maxSize === undefined) report(path, 'unbounded-collection');
        visit(def.valueType, `${path}[]`);
        break;
      case 'ZodAny':
      case 'ZodUnknown':
        report(path, 'unbounded-any');
        break;
      case 'ZodLazy':
        report(path, 'recursive-schema'); // not descended into: it may never end
        break;
      case 'ZodTuple':
        (Array.isArray(def.items) ? def.items : []).forEach((item: unknown, i: number) => visit(item, `${path}[${String(i)}]`));
        visit(def.rest, `${path}[]`);
        break;
      case 'ZodUnion':
      case 'ZodDiscriminatedUnion': {
        const options = def.options instanceof Map ? [...def.options.values()] : Array.isArray(def.options) ? def.options : [];
        for (const option of options) visit(option, path);
        break;
      }
      case 'ZodIntersection':
        visit(def.left, path);
        visit(def.right, path);
        break;
      case 'ZodOptional':
      case 'ZodNullable':
      case 'ZodDefault':
      case 'ZodCatch':
      case 'ZodReadonly':
        visit(def.innerType, path);
        break;
      case 'ZodBranded':
        visit(def.type, path);
        break;
      case 'ZodEffects':
        visit(def.schema, path);
        break;
      default:
        break; // numbers, booleans, enums, literals, dates, bigints… are O(1)
    }
    active.delete(node as object);
  };

  visit(schema, '');
  return [...found.values()];
}

const isZodDtoClass = (type: unknown): type is ZodDto =>
  typeof type === 'function' && (type as Partial<ZodDto>).isZodDto === true && typeof (type as Partial<ZodDto>).schema === 'object';

/** Every policy violation in every DTO used by a route of the application, one finding per (DTO, path, rule). */
export function findUnboundedRouteSchemas(
  app: INestApplicationContext,
  options: SchemaPolicyAuditOptions = {},
): RouteSchemaFinding[] {
  const allow = options.allow ?? [];
  for (const entry of allow)
    if (typeof entry.reason !== 'string' || entry.reason.length < 10)
      throw new Error('schema policy allowance needs a written reason (at least 10 characters) saying why this input may be unbounded');

  const routesByDto = new Map<ZodDto, Set<string>>();
  for (const param of collectRouteParams(app)) {
    if (!isZodDtoClass(param.declared)) continue;
    const routes = routesByDto.get(param.declared) ?? new Set<string>();
    routes.add(`${param.controller}.${param.handler}`);
    routesByDto.set(param.declared, routes);
  }

  const findings: RouteSchemaFinding[] = [];
  for (const [dto, routes] of routesByDto) {
    for (const f of inspectSchemaBounds(dto.schema)) {
      const finding: RouteSchemaFinding = { ...f, dto: dto.name || 'anonymous', routes: [...routes].sort() };
      if (!allow.some((a) => a.matches(finding))) findings.push(finding);
    }
  }
  return findings.sort((a, b) => `${a.dto}.${a.path}.${a.rule}`.localeCompare(`${b.dto}.${b.path}.${b.rule}`));
}

/** Throws one Error listing every violation — the shape a CI failure should have. */
export function assertRouteSchemasBounded(app: INestApplicationContext, options: SchemaPolicyAuditOptions = {}): void {
  const findings = findUnboundedRouteSchemas(app, options);
  if (findings.length === 0) return;
  const lines = findings.map((f) => `  ${f.dto} at '${f.path}': ${f.rule} — ${HINTS[f.rule]} (used by ${f.routes.join(', ')})`);
  throw new Error(`${findings.length} public input schema shape(s) are unbounded:\n${lines.join('\n')}`);
}
```
