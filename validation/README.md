# Validation Module

> **Layer 1 (Platform)** · `src/infrastructure/validation/` · NestJS 11 · Zod 3.25 (root `'zod'`) · TypeScript 5.x
> **Imports nothing from the project.** Runtime packages: `zod`, `@nestjs/common`, `@nestjs/core`. No DI tokens, no `forRoot()`, no configuration, no logging.

Validates every HTTP request's body, query string and route params against **Zod schemas declared once**, and lets the *same* schema object guard Queue and Event payloads. A failure is a **raw `ZodError`**; the Errors module turns it into the `400 VALIDATION_ERROR` response. The pipe marks the error it throws as *request-origin* so Errors can tell a client's bad input (400) from an application that failed to parse something internal (500); see section 6.4.

This README is the complete reference for *using* the module. For the history of every design decision (E-V1 … E-V23), the verbatim source and the verification procedure, see [`VALIDATION_MODULE_GUIDE.md`](./VALIDATION_MODULE_GUIDE.md) in this folder.

---

## Contents

1. [Quick reference](#1-quick-reference)
2. [What it is, and what it is not](#2-what-it-is-and-what-it-is-not)
3. [Position and dependency rules](#3-position-and-dependency-rules)
4. [Setup](#4-setup)
5. [Quick start: a new domain in four steps](#5-quick-start-a-new-domain-in-four-steps)
6. [How it works](#6-how-it-works)
7. [API reference](#7-api-reference)
8. [Behavior reference](#8-behavior-reference)
9. [Recipes](#9-recipes)
10. [Rules and anti-patterns](#10-rules-and-anti-patterns)
11. [Gotchas and known limitations](#11-gotchas-and-known-limitations)
12. [Security and performance](#12-security-and-performance)
13. [CI: the two audits](#13-ci-the-two-audits)
14. [Testing](#14-testing)
15. [File layout](#15-file-layout)
16. [Decision log (summary)](#16-decision-log-summary)
17. [Changing the module safely](#17-changing-the-module-safely)
18. [Troubleshooting](#18-troubleshooting)
19. [Compatibility and environment](#19-compatibility-and-environment)

---

## 1. Quick reference

**The flow**

```text
Schema (Zod, owned by the DOMAIN)
  └─ class XDto extends createZodDto(XSchema) {}          ← this line IS the registration
       ├─ HTTP         @Body() dto: XDto                  ← global APP_PIPE parses; the handler gets a validated plain object
       ├─ Queue/Event  validate(XSchema, job.data)        ← same schema object, same ZodError
       └─ WebSocket    @UsePipes(ZodValidationPipe) on the gateway, then @MessageBody() dto: XDto

Failure:  raw ZodError (flagged requestValidation by the pipe) → Errors module → 400 { code: 'VALIDATION_ERROR', details: [{ path, message }] }
```

**The 8 rules**

1. The domain owns the schema and exports it. The DTO only wraps it.
2. Every `@Body()` and every whole-object `@Query()` / `@Param()` is typed with a DTO class, imported as a **value** (never `import type`).
3. Query strings and route params are strings: use `queryInt()` / `queryBoolean()` and `isoDate()` / `isoDateTime()`. Never `z.coerce.boolean()` or `z.coerce.date()`.
4. Never `@UsePipes(ZodValidationPipe)` on an HTTP handler. Always apply it on WebSocket gateways.
5. Never catch, wrap or log a `ZodError` to produce a 400. Let it propagate.
6. **Shape only, and bounded.** No sanitizing, no async/DB checks in schemas. Every array on a public input is `boundedArray(item, max)`; every string has a cap (`text({ max })`).
7. `import { z } from 'zod'` (root entry). Never `zod/v4`.
8. Import the module only through its `index.ts`.

**Exports** (all from `index.ts`, nothing else is public)

| Export | Kind | One line |
|---|---|---|
| `createZodDto(schema)` | function | Turn a schema into a DTO class |
| `ZodDto<T>` | type | The static contract of a DTO class |
| `validate(schema, data)` | function | `schema.parse(data)` for Queue/Event boundaries |
| `ZodValidationPipe` | class | The pipe; applied manually on WebSocket gateways only |
| `ValidationModule` | class | Registers the pipe globally for HTTP (`AppModule` only) |
| `queryInt(opts?)` / `queryBoolean(opts?)` | functions | Correct query-string coercions |
| `boundedArray(item, max)` | function | An array whose oversized input is rejected before any element is parsed |
| `isoDate()` / `isoDateTime()` | functions | Strict ISO 8601 dates and instants |
| `text({ max, min?, multiline? })` | function | A capped string with no control characters |
| `isZodErrorLike(e)` / `summarizeZodIssues(e, max?)` | functions | Recognise a Zod error from any copy; describe it as `path:code` only |
| `findUnvalidatedRouteInputs` / `assertRouteInputsValidated` / `isValidationPipeRegistered` | functions | CI audit: the pipe is on and every route input is a DTO |
| `inspectSchemaBounds` / `findUnboundedRouteSchemas` / `assertRouteSchemasBounded` | functions | CI audit: no unbounded public input schema |

---

## 2. What it is, and what it is not

**It is** a small mechanism: a pipe, a DTO factory, a plain `validate()` function, a few input primitives, and two CI audits. It validates *shape*: types, formats, ranges, lengths, cross-field rules that are pure functions of the input.

**It is not**

| Not this | Where it lives |
|---|---|
| Sanitizing or escaping (HTML, URLs, paths, filenames, Unicode normalization) | Security module |
| Request body size limits | HTTP module |
| JSON depth / prototype-pollution guards | Security module |
| Uniqueness, existence, permission checks, anything async | The service layer |
| Turning a `ZodError` into an HTTP response, logging it, counting it | Errors module |
| Auditing WebSocket gateways | The Realtime module (when it exists) |
| Business-specific shapes (a phone number, a tooth number, a clinic code) | The owning domain |

**Validation is not sanitization.** A string that satisfies the schema comes back **byte-for-byte unchanged**. `<script>` is a valid `z.string()`. `text()` *rejects* control characters; it never strips them.

---

## 3. Position and dependency rules

Validation is **Layer 1 (Platform)**, a sibling of HTTP, Security, API Infrastructure and Errors. The architecture's dependency rule: a layer may depend only on layers below it.

| Direction | Allowed? |
|---|---|
| Validation imports a Layer 0 module (Config, Tracing, Logger) | **No.** It needs none, so it imports none. |
| Validation imports a sibling (Errors, HTTP, Security, API Infrastructure) | **No** — lateral imports are forbidden in both directions. |
| Validation imports anything above it (Queue, Idempotency, …, `AppModule`) | **No**, never. |
| A module **above** Validation imports `validation/index.ts` | **Yes** (Queue already does, for `validate()`). |
| A same-layer sibling (e.g. Errors) imports it | **No.** Errors recognises a `ZodError` by *structure* instead. |

Runtime packages are limited to exactly `zod`, `@nestjs/common` and `@nestjs/core`. **The module's own specs follow the same rule:** a test that needs Errors lives in `errors/integration/`, a test that needs `AppModule` lives in `src/`. `boundary.spec.ts` enforces all of this with TypeScript-AST scans, including positive controls so a dead matcher can never pass silently.

**How Validation and Errors cooperate without importing each other:** through exactly one thing, the `ZodError` shape. Validation throws it raw; Errors recognises it (including copies from a duplicated `zod` package or `zod/v4`) and maps it.

---

## 4. Setup

One-time, in the application. Domains never repeat this.

1. **`AppModule`** imports `ErrorsModule` and `ValidationModule`, once each. No feature module imports `ValidationModule`. Without `ErrorsModule`, a `ZodError` becomes a 500.
2. **`tsconfig.json`**: `experimentalDecorators` and `emitDecoratorMetadata` must be `true` (Nest reads parameter types from emitted metadata; this is how the pipe knows the DTO class).
3. **One application-level audit test** at `src/app.validation-audit.spec.ts` (section 13). It is the safety net for rule 2.
4. **CI** runs `tsc --noEmit -p tsconfig.json`. `ts-jest` runs transpile-only under `isolatedModules`, so type errors in specs are otherwise invisible.
5. Scripts should anchor the path: `jest src/infrastructure/validation/`. A bare `jest validation` is a regex on file paths and also matches `cache.invalidation.spec.ts`.

`ValidationModule` is a plain `@Module({ providers: [{ provide: APP_PIPE, useClass: ZodValidationPipe }] })`. Not `@Global`, no statics, no `forRoot()`/`forFeature()`.

---

## 5. Quick start: a new domain in four steps

Example: an `appointments` domain. (This code compiles against the module and passes the bounded-input audit with zero findings.)

```text
src/modules/appointments/
  dto/appointment.schemas.ts   Zod schemas + inferred types. No Nest imports, so workers can import it cheaply.
  dto/appointment.dto.ts       One DTO class per schema.
  appointments.controller.ts
```

(Splitting schemas from DTO classes is a convention, not a module rule.)

**Step 1: schemas** (pure Zod, exported)

```ts
// dto/appointment.schemas.ts
import { z } from 'zod';
import { boundedArray, isoDateTime, queryBoolean, queryInt, text } from '../../../infrastructure/validation';

const AppointmentFields = z.object({
  patientId: z.string().uuid(),
  dentistId: z.string().uuid(),
  startsAt: isoDateTime(),
  endsAt: isoDateTime(),
  notes: text({ max: 2000, multiline: true }).optional(),
  reminders: boundedArray(z.enum(['sms', 'email']), 2).default([]),
});

type Times = { startsAt: Date; endsAt: Date };
const endsAfterStarts = (v: Times, ctx: z.RefinementCtx) => {
  if (v.endsAt <= v.startsAt)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endsAt'], message: 'must be after startsAt' });
};

export const CreateAppointmentSchema = AppointmentFields.superRefine(endsAfterStarts); // refine LAST (section 11)
export const UpdateAppointmentSchema = AppointmentFields.omit({ patientId: true }).partial().strict();
export const AppointmentIdParamsSchema = z.object({ id: z.string().uuid() });
export const ListAppointmentsQuerySchema = z.object({
  page: queryInt({ min: 1, max: 1000, default: 1 }),
  pageSize: queryInt({ min: 1, max: 100, default: 20 }),
  upcomingOnly: queryBoolean({ default: false }),
  status: z.enum(['scheduled', 'completed', 'cancelled']).optional(),
  from: isoDateTime().optional(),
});

export type CreateAppointmentInput = z.infer<typeof CreateAppointmentSchema>; // services take the parsed OUTPUT
```

**Step 2: DTO classes** (the class declaration is the whole registration)

```ts
// dto/appointment.dto.ts
import { createZodDto } from '../../../infrastructure/validation';
import { AppointmentIdParamsSchema, CreateAppointmentSchema, ListAppointmentsQuerySchema, UpdateAppointmentSchema } from './appointment.schemas';

export class CreateAppointmentDto extends createZodDto(CreateAppointmentSchema) {}
export class UpdateAppointmentDto extends createZodDto(UpdateAppointmentSchema) {}
export class ListAppointmentsQueryDto extends createZodDto(ListAppointmentsQuerySchema) {}
export class AppointmentIdParamsDto extends createZodDto(AppointmentIdParamsSchema) {}
```

**Step 3: controller** (DTOs as parameter types, normal value imports)

```ts
import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { AppointmentIdParamsDto, CreateAppointmentDto, ListAppointmentsQueryDto, UpdateAppointmentDto } from './dto/appointment.dto'; // NOT `import type`

@Controller('appointments')
export class AppointmentsController {
  constructor(private readonly appointments: AppointmentsService) {}

  @Post() create(@Body() dto: CreateAppointmentDto) { return this.appointments.create(dto); } // dto.startsAt is a real Date
  @Patch(':id') update(@Param() p: AppointmentIdParamsDto, @Body() dto: UpdateAppointmentDto) { return this.appointments.update(p.id, dto); }
  @Get() list(@Query() q: ListAppointmentsQueryDto) { return this.appointments.list(q); } // q.page is a number, q.upcomingOnly a boolean
}
```

**Step 4: tests** (section 14): a pipe-level test per DTO, one negative HTTP test per route, and `expect(inspectSchemaBounds(MyDto.schema)).toEqual([])`.

---

## 6. How it works

### 6.1 The request path

`ZodValidationPipe` is registered through `APP_PIPE`, which makes it **global for HTTP**. For each handler parameter Nest calls `pipe.transform(value, metadata)`, where `metadata.metatype` is the parameter's declared TypeScript type (read from emitted decorator metadata).

| `metadata.metatype` | Pipe does |
|---|---|
| a class made by `createZodDto()` (`isZodDto === true`) | returns the parsed value; on failure throws the raw `ZodError` Zod built, flagged `requestValidation = true` (section 6.4) |
| anything else: `string`, `number`, `Object` (an `interface`), a plain class, `Array` | returns `value` **unchanged, by reference** |
| `isZodDto === true` but no usable `schema` | throws `TypeError: <Name> is marked isZodDto but carries no Zod schema — declare it with createZodDto(schema)` |

The pipe never branches on `metadata.type` (body / query / param / custom): the same rule everywhere. Transport conversion (strings to numbers or booleans) is the schema author's job.

### 6.2 Consequences to internalize

- **Validation is opt-in.** A forgotten DTO is silent: `@Body() b: SomeInterface`, `@Body() b: SomeClass`, `@Body() items: ItemDto[]` (declared type `Array`) and a DTO imported with `import type` (erased, becomes `Object`) all pass every field and every extra key through. This is why the CI audit (section 13) is part of the module.
- **The handler receives a plain object, not a DTO instance.** `new CreateAppointmentDto()` is an empty object and `instanceof CreateAppointmentDto` on parsed data is always `false`. The class is a type carrier and a marker.
- **The DTO's type is the schema's output** (`z.infer`): fields with `.default()` are required on the type; `.transform()` fields have the transformed type. `validate()` and `ZodDto.schema` accept schemas whose input differs from their output.
- **Static members are inherited**, so `class XDto extends createZodDto(S) {}` is complete as written.
- **Double-parse protection.** If the output of schema `S` reaches the pipe again for the *same* `S` (global `APP_PIPE` plus a stray `@UsePipes`), the pipe recognizes it through a private `WeakMap<output, schema>` and returns it as is. It is hardening, not permission: it is still redundant, and a *different* schema still validates the object normally. This only applies to object outputs.

### 6.3 Why WebSocket needs the pipe applied by hand

`@nestjs/websockets` builds its pipes context without the application config, so **global pipes never reach gateways**. Verified against a real socket.io gateway on Nest 11.2.7: without `@UsePipes(ZodValidationPipe)` an invalid payload reaches the handler and the client receives a success ack; with it, the payload is rejected. This is why `ZodValidationPipe` is exported.

### 6.4 Failure contract

Validation throws the **raw `ZodError`** Zod itself constructed. It never wraps it in `ValidationError` (that would need a Validation → Errors import, forbidden), never catches it, never logs it. The issues are identical whether they came from the pipe or from `validate()`.

**Request-origin flag (E-V23, "Errors review F-01").** A `schema.parse()` on an upstream response or a database row throws exactly the same `ZodError` as a bad request does, but one is the client's fault (400) and the other is an application defect (500). The pipe is the one place that *knows* the value came from the request, so it sets `requestValidation = true` (a non-enumerable property on the very `ZodError` instance Zod built) on the error it throws. A plain string property: no import, no shared symbol. To do that without a `try`/`catch` the pipe calls `.safeParse()` and throws `result.error` itself, which is what `.parse()` throws (it is implemented as exactly that), so the failure contract is unchanged. `validate()` deliberately does **not** set the flag: it serves Queue/Event boundaries, where a `ZodError` is not an HTTP client error. Errors' mapper keys on the flag (that side lives in the Errors module; this module only sets it).

---

## 7. API reference

### 7.1 `createZodDto(schema)`

```ts
function createZodDto<T extends ZodSchema>(schema: T): ZodDto<z.infer<T>>

interface ZodDto<T = unknown> {
  new (): T;
  readonly schema: ZodType<T, ZodTypeDef, unknown>;
  readonly isZodDto: true;   // the pipe's sole recognition signal
}
```

Returns a class with two statics (`schema`, `isZodDto = true`) whose instance type is the schema's output. Used only as a base class:

```ts
export class CreatePostDto extends createZodDto(CreatePostSchema) {}
```

- `class` base must be an object type. A schema whose **top level** is a union (`z.discriminatedUnion(...)`) cannot be a DTO base (TS2509). Nest it under `z.object({ x: ... })`.
- A refined schema (`.superRefine`, `.refine`) works as a DTO base.
- A top-level array schema also works (`createZodDto(z.array(Item))`), although a wrapper object is usually clearer.
- `ZodDto.schema` is also the contract other modules read structurally (API Infrastructure builds OpenAPI from it). Do not change the two static names.

### 7.2 `validate(schema, data)`

```ts
function validate<T>(schema: ZodType<T, ZodTypeDef, unknown>, data: unknown): T
```

Exactly `schema.parse(data)`. No DI, no async variant. Throws a raw `ZodError` with `issues` identical to the pipe's (byte-for-byte parity is tested), but **not flagged as request-origin**: if it escapes into an HTTP filter, Errors reports an application defect (500, logged with the issues), never a 400. So an HTTP handler must declare a DTO instead of calling `validate()` on the request body. A schema with an async refinement throws a plain `Error` (a programmer bug, deliberately not a `ZodError`).

### 7.3 `ZodValidationPipe`

```ts
@Injectable() class ZodValidationPipe implements PipeTransform
```

No constructor, no injected dependencies, no `Reflector`. `new ZodValidationPipe()` always works. **Apply by hand only on WebSocket gateways** (`@UsePipes(ZodValidationPipe)` on the gateway class), paired with Errors' `WsExceptionFilter`. Never on an HTTP handler.

### 7.4 `ValidationModule`

Registers `ZodValidationPipe` under `APP_PIPE`. Import it once in `AppModule`.

### 7.5 `queryInt(options?)` and `queryBoolean(options?)`

```ts
queryInt({ min?: number; max?: number; default?: number })
queryBoolean({ default?: boolean })
```

```ts
const ListQuery = z.object({
  page: queryInt({ min: 1, max: 1000, default: 1 }),
  published: queryBoolean({ default: true }),
});
```

| Input | `queryInt` | `queryBoolean` |
|---|---|---|
| `'7'`, `'-5'`, `'007'`, up to 15 digits | accepted, subject to `min`/`max` (`'007'` is `7`; `'-0'` is `0`, never `-0`) | rejected |
| `''`, `' 5'`, `'0x10'`, `'1e3'`, `'1.5'`, `'+5'`, `'Infinity'` | 400 | 400 |
| a repeated key (`?page=1&page=2`, an array) | 400 | 400 |
| `'true'` / `'false'` | 400 | accepted |
| `'yes'`, `'1'`, `'TRUE'`, `''` | 400 | 400 |
| absent | the `default` (or `undefined` when `.optional()`) | the `default` |
| out of range | **400, never clamped** | n/a |

**Declaration-time guards.** `queryInt` throws when the schema is built (module load), not on the first request, for: a default below `min` or above `max`, `min > max`, a fractional or non-finite bound, a default of more than 15 digits. Before this, `queryInt({ min: 1, default: 0 })` made every request that omitted the parameter a 400.

Why not `z.coerce.number()`: it is `Number(value)`: `''` and `' '` become `0`, hex and exponents parse, and a repeated key becomes `NaN`. Why not `z.coerce.boolean()`: `Boolean('false')` is `true`.

`queryInt` without `max` accepts up to 15 digits. Always give pagination parameters a `max`.

### 7.6 `boundedArray(item, max)`

```ts
function boundedArray<T extends ZodTypeAny>(item: T, max: number):
  ZodType<Array<z.output<T>>, ZodTypeDef, Array<z.input<T>>>
```

An array of at most `max` elements, each validated by `item`. Built as `z.array(z.unknown()).max(max).pipe(z.array(item))`: the cheap length check runs first and **no element is examined** when the array is too long. The result is one `too_big` issue on the array's own path.

Why not `z.array(item).max(max)`: Zod 3 keeps parsing *every* element after the length check fails and builds an issue for each bad one. Measured through the real Errors module and the real 1 MB body parser, with about 47,000 invalid items in one request: **~776 ms** of event-loop stall with no bound, **~655 ms** with `.max(100)`, **~59 ms** with `boundedArray`. A valid 1 MB body costs ~256 ms.

- Inside the limit it behaves exactly like `z.array(item)`: same output, same issue paths and codes (`items.1.id`), defaults and transforms applied.
- `z.infer` **and** `z.input` keep the element types.
- `max` is validated at declaration: `boundedArray(x, -1)` or `boundedArray(x, 1.5)` throws at module load. `max: 0` accepts only `[]`.
- Works nested, `.optional()`, `.default([])`, `.nullable()`.

### 7.7 `isoDateTime()` and `isoDate()`

```ts
isoDateTime()  // string → Date   (an instant)
isoDate()      // string → Date   (a calendar day, at 00:00:00 UTC)
```

| | accepted | rejected |
|---|---|---|
| `isoDateTime()` | `'2026-10-25T10:00:00Z'`, `'…T10:00:00.123Z'`, `'…T10:00:00+02:00'` (→ `08:00:00.000Z`), `'…T10:00Z'`, `'2024-02-29T12:00:00Z'` | `null`, `true`, `0`, `'1'`, `''`, `'garbage'`, `'Oct 25 2026'`, `'2026-10-25'` (use `isoDate()`), `'2026-10-25T10:00:00'` (**no zone**), `'2026-02-31T10:00:00Z'`, `'2025-02-29T10:00:00Z'`, month 13, hour 24, leading space, lowercase zone, more than 64 characters |
| `isoDate()` | `'2026-10-25'`, `'2024-02-29'` | `null`, numbers, `'2026-2-3'`, `'2026-13-01'`, `'2026-02-31'`, `'2025-02-29'`, any string carrying a time |

Why not `z.coerce.date()`: it is `new Date(value)`: `null` becomes 1970-01-01, `true` becomes 1970-01-01T00:00:00.001Z, `'1'` becomes 2001-01-01, and `'2026-02-31'` silently becomes March 3. A time without a zone is read in the *server's* time zone, which is a bug, not an input.

A malformed string is **one** issue (the calendar check does not run after the format check failed). The same rules apply in API Infrastructure's filter coercion, so a body and a filter never disagree about what a date is. A birth date has no instant or zone: store it in a `DATE` column (Prisma `@db.Date`) and read it back in UTC.

Neither helper reads the clock; they only parse the string they are given.

### 7.8 `text(options)`

```ts
text({ max: number; min?: number; multiline?: boolean })   // string
```

A string with a **required** length cap that contains no control characters (C0 controls and DEL). `multiline: true` additionally allows TAB, LF and CR (a free-text note). Names, titles and codes stay single-line (the default).

- Rejects, never rewrites: the accepted value is byte-for-byte the value sent (`'  Dr. Amal  '` stays padded).
- Arabic text, emoji and surrogate pairs are accepted.
- A too-long string that also carries a control character reports two issues (`too_big`, `invalid_string`).
- Declaration-time guards: `max` must be a whole number ≥ 1; `min` ≥ 0 and ≤ `max`.

Why: `z.string()` accepts NUL and every other control character. PostgreSQL cannot store NUL in text (the write fails at the database, a 500), and CR/LF inside a logged value forges log lines. Unicode normalization and HTML/URL handling are Security's, deliberately not here.

### 7.9 `isZodErrorLike(error)` and `summarizeZodIssues(error, max = 20)`

```ts
interface ZodErrorLike { readonly name: 'ZodError'; readonly issues: ReadonlyArray<{ path?: unknown; code?: unknown }> }
function isZodErrorLike(error: unknown): error is ZodErrorLike
function summarizeZodIssues(error: ZodErrorLike, max = 20): string[]
```

```ts
if (isZodErrorLike(err)) logger.warn({ issues: summarizeZodIssues(err) });
// ['items.[].id:invalid_string', '(root):invalid_type']
```

- `isZodErrorLike` is **structural** (`name === 'ZodError'` and an `issues` array), so it matches errors from this Zod, from `zod/v4`, and from a duplicated `zod` package, where `instanceof ZodError` is silently `false`.
- `summarizeZodIssues` emits `path:code` only, at most `max` entries. Array indexes collapse to `[]` (an index is request-controlled and would explode log cardinality), each segment and code is clipped to 40 characters, the root path is `(root)`. It **never contains a message or a received value**.
- Why not `error.message`: it is the JSON of every issue, including received values for enum/literal mismatches. A 90,000-character invalid input produced a 90,057-character message. Logging it writes request data (patient data, in a clinic platform) into the log pipeline.
- Intended for modules **above** Validation (Queue, Idempotency, Events, Realtime). The output format is identical to what Queue already logs.

### 7.10 Route audit: `findUnvalidatedRouteInputs`, `assertRouteInputsValidated`, `isValidationPipeRegistered`

```ts
isValidationPipeRegistered(app: INestApplicationContext): boolean
findUnvalidatedRouteInputs(app, options?: RouteInputAuditOptions): UnvalidatedRouteInput[]
assertRouteInputsValidated(app, options?: RouteInputAuditOptions): void   // throws one Error listing every problem

interface RouteInputAuditOptions {
  includeNamedPrimitives?: boolean;                      // also report @Param('id') id: string
  ignore?: (f: UnvalidatedRouteInput) => boolean;        // accept one ON PURPOSE
  requireGlobalPipe?: boolean;                           // default true
}
interface UnvalidatedRouteInput {
  controller: string; handler: string; index: number;
  source: 'body' | 'query' | 'param'; key?: string;
  declaredType: string; note?: string;
}
```

It reads Nest's own route metadata (never calls a handler, starts a server, or logs) and reports every `@Body()` / whole-object `@Query()` / `@Param()` whose declared type is not a `createZodDto()` class and which carries no pipe of its own. Also caught: `import type` DTOs (declared type `Object`) and array bodies (`Array`).

Two hardenings you should know about:

- **It proves the pipe is registered.** `assertRouteInputsValidated` also fails when no `ZodValidationPipe` is registered anywhere in the provider graph. Declared types alone say nothing about whether `ValidationModule` was imported: an application that forgot it had a green audit while every invalid body returned 2xx. Pass `{ requireGlobalPipe: false }` only for an application that wires the pipe some other way.
- **An own `ZodValidationPipe` is not a decision.** `@Body(new ZodValidationPipe()) b: SomeInterface` validates nothing (the pipe acts only on DTO classes) and is reported with a note saying so. Any *other* own pipe (`ParseUUIDPipe`, `ParseArrayPipe`, a custom one) is an explicit author decision and is accepted.

### 7.11 Schema policy audit: `inspectSchemaBounds`, `findUnboundedRouteSchemas`, `assertRouteSchemasBounded`

```ts
inspectSchemaBounds(schema: unknown): { path: string; rule: SchemaPolicyRule }[]       // ONE schema, no app needed
findUnboundedRouteSchemas(app, options?): RouteSchemaFinding[]                        // every DTO used by a route
assertRouteSchemasBounded(app, options?): void                                        // throws one Error listing every violation

interface SchemaPolicyAuditOptions { allow?: readonly { reason: string; matches: (f: RouteSchemaFinding) => boolean }[] }
```

Implements architecture principle 18 (every unbounded collection on a public input has an explicit capacity). Findings are one per (DTO, path, rule) and list every route that uses the DTO.

| Rule | Trips on | Fix |
|---|---|---|
| `unbounded-array` | any array not built with `boundedArray()` (a bare `.max()` does **not** count) | `boundedArray(item, max)` |
| `unbounded-string` | a string with no `max`/`length` and no fixed-width format (`uuid`, `ulid`, `cuid`, `cuid2`, `nanoid`, `ip`, `date`) | `.max(n)` or `text({ max })` |
| `unbounded-record` | `z.record()` | bound it another way, or allow it with a reason |
| `unbounded-collection` | `z.map()`, or `z.set()` without `.max()` | same |
| `passthrough-object` | `.passthrough()` / `.catchall()` (unknown keys kept: mass assignment) | drop it |
| `unbounded-any` | `z.any()` / `z.unknown()` | give it a shape |
| `recursive-schema` | `z.lazy()` (deep input can overflow the stack: a `RangeError`, i.e. a 500) | avoid, or allow with a reason |

Numbers are not reported (O(1)). **Every `allow` entry needs a written reason of at least 10 characters**; the audit refuses an empty or trivial one. The schemas this module builds (`queryInt`, `queryBoolean`, `isoDate`, `isoDateTime`, `text`, `boundedArray`) never trip it, including after `.describe()`, `.optional()` or `.default()`. The walker reads Zod 3's `_def.typeName` structurally; `schema-policy-audit.spec.ts` pins every name and field it reads against the installed Zod.

---

## 8. Behavior reference

### 8.1 What a successful parse returns

A **fresh plain object**. The input is never mutated. Defaults and transforms are applied. **Unknown keys are stripped** (Zod's default); use `.strict()` to reject them. Strings that satisfy the schema come back unchanged. `.partial()` does **not** apply `.default()` values (`Base.partial().parse({})` is `{}`), which is what a PATCH needs.

### 8.2 What a client receives on failure (rendered by Errors, not by this module)

```text
HTTP 400  { code: 'VALIDATION_ERROR', message: 'Validation failed',
            details: [{ path: 'patientId', message: 'Required' }], traceId?: '...' }
```

- One `details` entry per failing field (all issues in one response).
- `path` is dotted (`address.city`, `reminders.0`); a root-level failure has an empty path.
- **Capped:** at most 50 entries, then a final `{ path: '', message: 'N more errors omitted' }`. Each `message` and each `path` is capped at 200 characters (Zod can quote the offending input in a message).
- A `ZodError` from `zod/v4` or a duplicated copy is recognized the same way.
- `details` carries only `{ path, message }`: no Zod `code` (so clients cannot branch on error type or localize). Use `issue.path` / `issue.code` only in server-side code and tests.

### 8.3 Outside HTTP

The `ZodError` is **not** an `AppError`: no `httpStatus`, `retryable` or `category`, and `validate()` does not flag it as request-origin (section 6.4). A Queue consumer or event handler must branch on it itself (`isZodErrorLike`) and treat a malformed payload as **non-retryable** (it never heals on retry). Queue already classifies it that way and dead-letters it.

### 8.4 Query-string facts (verified through real Express)

Query values arrive as strings, or as arrays when a key repeats. Scalar schemas reject arrays, by design (not first-wins, not last-wins). Everything the pipe does is the same for `@Body`, `@Query` and `@Param`.

---

## 9. Recipes

### 9.1 Create vs update (PATCH)

Build variants from one base `z.object`: `.omit()`, `.pick()`, `.extend()`, `.partial()`. `.partial()` does not apply defaults, so an absent field is never overwritten. Add `.strict()` where a typo should be an error. A cross-field rule on a partial needs guards: `if (v.startsAt && v.endsAt && v.endsAt <= v.startsAt)`.

### 9.2 Route params

`@Param() p: AppointmentIdParamsDto` validates. `@Param('id') id: string` passes through **unvalidated** by design; use it only when any string is acceptable, or give it its own pipe (`@Param('id', ParseUUIDPipe)`).

### 9.3 Nested objects, cross-field rules

All plain Zod; the module adds no second vocabulary. Nested failures get dotted paths. A `superRefine` that calls `ctx.addIssue({ path: ['endsAt'], ... })` reports under that path.

### 9.4 Unions

A top-level union cannot be a DTO base. Nest it one level down:

```ts
const PaymentSchema = z.object({
  payment: z.discriminatedUnion('type', [
    z.object({ type: z.literal('card'), last4: z.string().length(4) }),
    z.object({ type: z.literal('bank_transfer'), iban: z.string().min(5) }),
  ]),
});
export class PaymentDto extends createZodDto(PaymentSchema) {}
```

### 9.5 Queue and event boundaries

No Nest request cycle there, so no pipe. Reuse **the same exported schema object**:

```ts
import { isZodErrorLike, summarizeZodIssues, validate } from '../../infrastructure/validation';
import { CreateAppointmentSchema, type CreateAppointmentInput } from './dto/appointment.schemas';

export async function handle(job: { data: unknown }) {
  try {
    const input: CreateAppointmentInput = validate(CreateAppointmentSchema, job.data); // dates arrive as Date
    // ... do the work
  } catch (e) {
    if (isZodErrorLike(e)) {
      logger.warn({ issues: summarizeZodIssues(e) }); // path:code only — NEVER e.message
      // A malformed payload never heals on retry: dead-letter, do not retry.
    }
    throw e;
  }
}
```

`validate()` is synchronous. JSON serialization turns a `Date` into an ISO string, which `isoDateTime()` accepts on the consumer side. You can also use a DTO's schema: `validate(CreateAppointmentDto.schema, data)`.

### 9.6 WebSocket gateways

```ts
import { UseFilters, UsePipes } from '@nestjs/common';
import { MessageBody, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import { ZodValidationPipe } from '../../infrastructure/validation';
import { WsExceptionFilter } from '../../infrastructure/errors';

@WebSocketGateway()
@UsePipes(ZodValidationPipe)
@UseFilters(WsExceptionFilter)
export class AppointmentsGateway {
  @SubscribeMessage('appointment.create')
  handle(@MessageBody() dto: CreateAppointmentDto) { /* validated */ }
}
```

Without `@UseFilters(WsExceptionFilter)` the client receives a generic `Internal server error` that **echoes the payload** in `cause.data`. Add a negative-payload test per gateway; the audits do not cover gateways.

### 9.7 Bulk endpoints

`@Body() items: ItemDto[]` is **not** validated (declared type `Array`); the route audit reports it. Wrap the array in an object, or build the DTO from an array schema:

```ts
class BulkDto extends createZodDto(boundedArray(ItemSchema, 100)) {}
@Post('bulk') bulk(@Body() items: BulkDto) {}
```

### 9.8 Types for services

`z.infer<typeof Schema>` (output) is what handlers and services receive. `z.input<typeof Schema>` is what the schema accepts (fields with defaults are optional); use it for producers.

### 9.9 Reading a `ZodError` in code

Use `issue.path` (an array such as `['author', 'id']`) and `issue.code`. **Never match on `issue.message`**: its wording is version-specific.

---

## 10. Rules and anti-patterns

| # | Don't | Why | Instead |
|---|---|---|---|
| 1 | Wrap a `ZodError` in `ValidationError` | Needs a forbidden Validation → Errors import; double-maps | Let it propagate raw |
| 2 | Hand-written `interface` + manual checks | Two sources of truth; bypasses the pipe | Schema + `createZodDto()` |
| 3 | Duplicate a schema for HTTP and Queue | They drift | Export the schema; the DTO wraps it, `validate()` uses it |
| 4 | Sanitize, escape or trim in the module or the pipe | Shape is not safety; depends on where the string goes | Security module or the domain |
| 5 | Add a body-size field to this module's config | Size limits are HTTP's | HTTP's body-size guard |
| 6 | Import any sibling or higher module into `validation/` | Breaks the dependency rule | Framework tokens / `ZodError` structure only |
| 7 | Build a separate WebSocket pipe | One pipe only | `@UsePipes(ZodValidationPipe)` on the gateway |
| 8 | Log validation failures in this module | Errors logs every caught exception once | Nothing |
| 9 | `z.coerce.boolean()` | `Boolean('false') === true` | `queryBoolean()` |
| 10 | `@UsePipes(ZodValidationPipe)` on an **HTTP** handler | Redundant double parse | Nothing; `APP_PIPE` covers HTTP |
| 11 | A top-level union as a DTO | TS2509 | Nest it under `z.object()` |
| 12 | Async refinements or transforms | `.parse()` is sync; throws a plain `Error` | Do async checks in the service |
| 13 | `import type { SomeDto }` in a controller | Erased; validation silently off | Normal value import |
| 14 | `import { z } from 'zod/v4'` for schemas | Different `ZodError` class; `createZodDto` is typed for Zod 3 | Root `'zod'` only |
| 15 | Assert on `ZodError` message text | Wording is version-specific | Assert on `path` and `code` |
| 16 | Rely on `new Dto()` / `instanceof Dto` for parsed data | The DTO is a type carrier | Treat parsed data as a plain object |
| 17 | `z.array(item).max(n)` on a public input | Zod still parses every element (a 1 MB body stalled the event loop ~0.66 s) | `boundedArray(item, n)` |
| 18 | `z.coerce.date()` on an input | `null` → 1970, `'1'` → 2001, `'2026-02-31'` → March 3 | `isoDate()` / `isoDateTime()` |
| 19 | A bare `z.string()` for names, titles, codes, notes | Accepts NUL and control characters | `text({ max })` |
| 20 | A test in `validation/` that imports Errors, another module or `AppModule` | A module never depends on one after it, not even from a spec | `errors/integration/` or `src/` |
| 21 | Log `error.message` of a `ZodError` | Contains received values | `summarizeZodIssues(e)` |
| 22 | A fourth private copy of "is this a ZodError?" | Copies drift | `isZodErrorLike` (modules above Validation); Errors keeps its one structural copy |
| 23 | `validate(schema, req.body)` inside an HTTP handler | `validate()` is not flagged request-origin: a bad body becomes a 500, not a 400 (E-V23) | Declare a `createZodDto()` DTO and type the parameter with it |

---

## 11. Gotchas and known limitations

1. **`import type` of a DTO silently disables validation.** Verified: `POST {}` returned 201 and reached the handler; `tsc` was clean. The audit catches it. Check that no lint auto-fix (`consistent-type-imports`) rewrites DTO imports.
2. **WebSocket gateways are not covered by `APP_PIPE`** (section 6.3). There is no real-gateway test in this repo until the Realtime module adds `@nestjs/websockets`; when it does, Realtime owns the gateway audit.
3. **Refinements go last.** `.superRefine()` / `.refine()` return a `ZodEffects`, which has no `.partial()`, `.extend()`, `.pick()` or `.omit()` (they fail to compile). Build variants from the base `z.object`, then refine each.
4. **Top-level unions cannot be DTOs** (TS2509). A test fails on purpose if this is ever lifted.
5. **The DTO type is the schema's output.** `.default()` fields are required on the type; `.transform()` changes it.
6. **`validate()` and the pipe are synchronous.**
7. **Unknown keys are silently stripped.** Not an error; use `.strict()` to reject.
8. **Repeated query keys are rejected** by scalar schemas.
9. **The raw `ZodError` is not an `AppError`** (section 8.3), and only the **pipe** flags it as request-origin: a `ZodError` your own code throws (including from `validate()`) reaches the client as a 500 by design (E-V23). Validate request data with a DTO.
10. **Zod copies and `zod/v4`.** Errors recognizes a `ZodError` structurally, so a copy still becomes a 400. `createZodDto()` is typed for Zod 3 schemas; `zod/v4` schemas work at runtime but need a cast.
11. **A bare `.max()` is not a bound.** Use `boundedArray` (section 7.6).
12. **The `z.coerce.boolean()` ban is enforced only inside `validation/`.** `boundary.spec.ts` scans this folder, not your domains. Add a lint rule (`no-restricted-syntax` on `z.coerce.boolean` and `z.coerce.date`) for domain code, or catch it in review.
13. **Validation does not cap the request.** `boundedArray` and `text` bound one field; the whole body is capped by HTTP's body-size limit (1 MB by default at the moment, which is large for a JSON API of small objects). Keep the global limit low and raise it per route.
14. **The audits only see what Nest's metadata shows.** Custom decorators, `@Headers()`, multipart and gateway handlers are outside both audits: validate them by hand and say so with `ignore` / `allow`.
15. **Recursive schemas (`z.lazy`)** on a public input throw a `RangeError` (not a `ZodError`) on very deep input: a 500 plus an ERROR log.

---

## 12. Security and performance

### 12.1 Security posture

| Concern | Status |
|---|---|
| Mass assignment (extra fields) | Protected: Zod strips unknown keys; `.passthrough()` is flagged by the policy audit |
| Prototype pollution | Tested safe: `__proto__` keys are dropped under `.passthrough()`; `z.record` is safe |
| Shared mutable defaults across requests | Tested safe (Zod 3.25.76 gives each parse its own `[]` / `{}`) |
| Injection / XSS | Out of scope by design; Security owns the sanitizers |
| Payload-shape DoS | Mitigated by `boundedArray` + the policy audit + a low HTTP body limit |
| Date/number coercion surprises | `isoDate` / `isoDateTime` / `queryInt` |
| Control characters / NUL | `text()` |
| Input reflected in errors | Capped: 200 chars per message, 50 details on HTTP; `summarizeZodIssues` outside HTTP |
| Sensitive data in logs | The module logs nothing; use `summarizeZodIssues`, never `error.message` |
| Unvalidated routes | The route audit (and the pipe-registered check) |
| Supply chain | One runtime dependency (`zod`) |

### 12.2 Performance (indicative, from a single sandbox core)

- A typical 6-field body (2 UUIDs, 2 dates, an optional string, an enum array): about **16 µs** per parse. The pipe itself adds about 0.2 µs (1.5%); the `WeakMap` guard is not a cost.
- At 5,000 requests per second, that is about 8% of one core. The module is stateless, does no I/O, holds no locks and builds schemas once at startup, so it scales linearly by adding instances.
- `queryInt` is about 2× slower than `z.coerce.number()` (≈17 µs vs ≈8.5 µs for two fields): irrelevant at this scale.
- What can actually hurt is **payload shape**: one crafted 1 MB request against an unbounded array stalled an instance's event loop for ~0.78 s. That is what `boundedArray`, the policy audit and a lower HTTP body limit are for.

Treat these as indicative: load-test your real endpoints before launch and watch event-loop lag.

---

## 13. CI: the two audits

Put **one** test in the application's own folder (not under `infrastructure/`: it imports `AppModule`, and a lower-layer test importing the composition root is an upward dependency).

```ts
// src/app.validation-audit.spec.ts
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from './app.module';
import { assertRouteInputsValidated, assertRouteSchemasBounded } from './infrastructure/validation';

describe('public inputs of the real application', () => {
  let app: INestApplication;
  beforeAll(async () => {
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    await app.init();
  }, 60_000);
  afterAll(async () => { await app?.close(); });

  it('the pipe is registered and every route input is a DTO', () => {
    assertRouteInputsValidated(app); // also fails if ValidationModule is missing
    // Accept one on purpose (signed webhook, raw upload):
    // assertRouteInputsValidated(app, { ignore: (f) => f.controller === 'StripeWebhookController' });
  });

  it('no public input schema is unbounded', () => {
    assertRouteSchemasBounded(app);
    // An exception needs a written reason:
    // assertRouteSchemasBounded(app, { allow: [{ reason: 'free-text search; HTTP caps the query string', matches: (f) => f.dto === 'SearchQueryDto' }] });
  });
});
```

Notes: booting `AppModule` may need infrastructure (database, Redis) or overrides for it. The audits never call a handler, start a server or log. The schema audit will fail on any existing DTO with an unbounded array/string or `.passthrough()`: that is its job: fix the DTO, or `allow` it with a reason.

---

## 14. Testing

### 14.1 Run

```bash
npx jest src/infrastructure/validation/ --ci      # 12 suites / 386 tests
npx jest src/infrastructure/errors/ --ci          # includes the Validation ⇄ Errors integration specs
npx jest src/app.validation-audit --ci            # needs your AppModule
npx tsc --noEmit -p tsconfig.json                 # the ONLY command that type-checks specs
```

### 14.2 What is covered

| Suite | Tests | Proves |
|---|---:|---|
| `review-regressions.spec.ts` | 26 | Pipe hardening, `queryBoolean`/`queryInt`, the route audit, Nest metadata constants pinned |
| `boundary.spec.ts` | 49 | The architecture, by TypeScript AST (section 14.3) |
| `pipes/zod-validation.pipe.spec.ts` | 67 | DTO validation, raw `ZodError`, narrow scope, uniform across `metadata.type`, query coercion, shape-only |
| `validate.spec.ts` | 25 | `validate()` and byte-for-byte parity with the pipe |
| `validation.module.spec.ts` | 25 | Real Nest + Express wiring, a no-module control |
| `dto/create-zod-dto.spec.ts` | 8 | Statics, inheritance, one schema reference |
| `dto/create-zod-dto.types.spec.ts` | 12 | Compile-time inference via the TS compiler API |
| `schemas/primitives.spec.ts` | 76 | `boundedArray`, `isoDate`, `isoDateTime`, `text` |
| `schemas/query-schemas.spec.ts` | 7 | `queryInt` declaration guards, `-0` |
| `zod-error.spec.ts` | 18 | The Zod-error contract |
| `testing/route-input-audit.spec.ts` | 10 | Pipe-registered check, own-pipe rule |
| `testing/schema-policy-audit.spec.ts` | 63 | Pinned Zod internals, every rule, route-level audit |
| `errors/integration/validation-pipe.integration.spec.ts` | 13 | Real `ErrorsModule`: 400 shape, logged once, counted once |
| `errors/integration/validation-review.integration.spec.ts` | 8 | Reflection cap, `zod/v4`, double pipe, the new primitives through a real request |
| `src/app.validation-audit.spec.ts` | 2 | Application level |

### 14.3 What `boundary.spec.ts` enforces

- **Exact file tree** (eleven production files, no `health/` or `metrics/`).
- **Zero dependencies:** no relative import escaping `validation/`, in production files **and** in this module's own specs; packages limited to `@nestjs/common`, `@nestjs/core`, `zod` (bare entry); no `require()` / dynamic `import()`; no `process.env`.
- **Tokens:** no `Symbol.for`, no `Symbol()`; `validation.tokens.ts` is exactly `export {};`.
- **Public surface:** exactly the list in section 1; type-only exports pinned separately; no `export *`.
- **One failure contract:** no `try`/`catch`, no reference to `ValidationError`; `.parse()` called only by `validate()`, and `.safeParse()` only by the pipe (which throws `result.error` after flagging it), so there are still exactly two validation entry points (E-V23).
- **Silent and shape-only:** no `console` or logger references; no `replace` / `trim` / `escape` / `sanitize` calls.
- **No clock:** no `Date.now()` and no argument-less `new Date()` (`new Date(value)` only parses).
- **Shape:** exactly the classes `AugmentedZodDto`, `ValidationModule`, `ZodValidationPipe`; the pipe has no constructor, `@Inject` or `Reflector`; the module is not `@Global`.
- **`z.coerce.boolean()` banned** inside `validation/`.
- **Positive controls:** every matcher is fed a snippet it *must* trip, so "no matches" can never mean "dead matcher".

### 14.4 How the guards were validated

Passing tests prove little on their own, so each guard was **mutation-tested**: a violation was injected into the real sources and the matching suite had to go red, then the file was restored. In the second review, 15 of 15 injected regressions were caught (the audit not checking the pipe, an own pipe counting as handled, `boundedArray` back to `z.array().max()`, `isoDateTime` back to `z.coerce.date()`, `isoDate` skipping the calendar check, `text()` allowing control characters, `queryInt` losing its declaration check or returning `-0`, the policy audit not reporting arrays or strings, `isZodErrorLike` failing on a foreign copy, the summary leaking a message, production code reading the clock or importing `../errors`, and a spec importing `../errors`).

### 14.5 Testing your own DTOs

```ts
import { ZodError } from 'zod';
import { inspectSchemaBounds, validate, ZodValidationPipe } from '../../infrastructure/validation';

const pipe = new ZodValidationPipe(); // no constructor args
const asBody = (value: unknown) => pipe.transform(value, { type: 'body', metatype: CreateAppointmentDto });

it('applies defaults', () => { expect(asBody(validBody)).toMatchObject({ reminders: [] }); });

it('rejects an invalid range; assert on path and code, never on message', () => {
  let err: unknown;
  try { asBody({ ...validBody, endsAt: validBody.startsAt }); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(ZodError);
  expect((err as ZodError).issues[0]).toMatchObject({ path: ['endsAt'], code: 'custom' });
});

it('the same schema behaves identically at a queue boundary', () => {
  expect(() => validate(CreateAppointmentDto.schema, {})).toThrow(ZodError);
});

it('the DTO has no unbounded shape', () => { expect(inspectSchemaBounds(CreateAppointmentDto.schema)).toEqual([]); });
```

**One negative HTTP test per route that uses a DTO** (this is what catches a silently disabled DTO):

```ts
const res = await request(app.getHttpServer()).post('/appointments').set(authHeaders).send({});
expect(res.status).toBe(400);
expect(res.body.code).toBe('VALIDATION_ERROR');
expect(res.body.details.map((d: { path: string }) => d.path)).toContain('patientId');
```

Guards run **before** pipes, so the test must pass your auth guard (a valid token or an overridden guard), or you will be testing a 401.

### 14.6 Why the compile-time tests look unusual

`ts-jest` runs transpile-only (`isolatedModules`), so a spec containing `const n: number = 'x'` *passes*, and `tsconfig.build.json` excludes specs. `create-zod-dto.types.spec.ts` therefore holds TypeScript **source text** and type-checks it in memory with the compiler API under the repo's own options: correct fixtures must yield zero diagnostics, each deliberately wrong fixture must yield its specific code. A Windows-only bug (compiler hosts pass forward-slash paths) is pinned by a regression test.

---

## 15. File layout

```text
src/infrastructure/validation/
├── README.md                       This file.
├── VALIDATION_MODULE_GUIDE.md      Full reference: decision log, verification procedure, verbatim source.
├── index.ts                        The ONLY public surface.
├── validation.module.ts            @Module providing ZodValidationPipe under APP_PIPE.
├── validation.tokens.ts            Intentionally empty (`export {};`).
├── validate.ts                     validate(schema, data).
├── zod-error.ts                    isZodErrorLike() / summarizeZodIssues().
├── dto/create-zod-dto.ts           createZodDto() + the ZodDto<T> interface.
├── pipes/zod-validation.pipe.ts    ZodValidationPipe.
├── schemas/query-schemas.ts        queryInt() / queryBoolean().
├── schemas/primitives.ts           boundedArray() / isoDate() / isoDateTime() / text().
├── testing/route-input-audit.ts    Route audit + isValidationPipeRegistered().
├── testing/schema-policy-audit.ts  Schema policy audit.
└── *.spec.ts                       Colocated specs (they import nothing outside this folder).

src/infrastructure/errors/integration/
├── validation-pipe.integration.spec.ts
└── validation-review.integration.spec.ts

src/app.validation-audit.spec.ts    Application-level CI guard (needs AppModule).
```

---

## 16. Decision log (summary)

Full rationale and evidence: `VALIDATION_MODULE_GUIDE.md`, section 10.

| ID | Decision |
|---|---|
| D1 / E-V2 | `ZodSchema<T>` → `ZodType<T, ZodTypeDef, unknown>`; output type unchanged. |
| L1 / E-V3 | A top-level union cannot be a DTO base (TS2509). |
| E-V1 | `APP_PIPE` does not reach WebSocket handlers; export the pipe, gateways use `@UsePipes`. |
| E-V4 | `npm test` does not type-check specs; add `tsc --noEmit` to CI. |
| E-V6 / E-V8 | `@UsePipes` on an HTTP handler double-parses; the same schema's output is not parsed again. |
| E-V7 / E-V9 | `import type` of a DTO silently disables validation; mitigated by the route audit. |
| E-V10 | `queryBoolean()` / `queryInt()`. |
| E-V11 | A class marked `isZodDto` without a schema fails with a named `TypeError`. |
| E-V12 | Errors recognizes a `ZodError` by contract and caps each message at 200 characters. |
| E-V13 | The route audit proves the pipe is registered (`requireGlobalPipe`, default true). |
| E-V14 | An own `ZodValidationPipe` on a non-DTO type is reported. |
| E-V15 | `boundedArray()` and the schema policy audit (principle 18). |
| E-V16 | `isoDate()` / `isoDateTime()` replace `z.coerce.date()`. |
| E-V17 | `text({ max })`: rejects control characters, never rewrites. |
| E-V18 | `isZodErrorLike()` / `summarizeZodIssues()`: the one Zod-error contract. |
| E-V19 | `queryInt` declaration-time guards; `-0` becomes `0`. |
| E-V20 | Specs that depended upward were moved (to `errors/integration/` and `src/`); `boundary.spec.ts` enforces it for specs. |
| E-V21 | Deliberately not built: a gateway audit, Unicode/HTML sanitization, a JSON-depth guard, a body-size cap (Realtime, Security, HTTP own them). |
| E-V22 | **Open:** three strict-coercion implementations exist (here, API Infrastructure pagination, API Infrastructure filters); consolidating them needs a shared home both may depend on. |
| E-V23 | The pipe flags the `ZodError` it throws as request-origin (`requestValidation = true`, non-enumerable) so Errors can map a request's bad input to 400 and an internal parse failure to 500; `validate()` does not flag. Required `.safeParse()` in the pipe (still thrown as is). |

---

## 17. Changing the module safely

Before editing:

1. Re-read this README's sections 10 and 11 and the guide's decision log: most "improvements" are listed anti-patterns.
2. Keep the public surface to the list in section 1. A new export means updating `boundary.spec.ts` *and* the spec.
3. **Dependency direction:** the module imports nothing from the project, and neither do its specs.

After editing, all of these must be green: `boundary.spec.ts` (it names the invariant you broke), the validation suites, the Errors integration specs, `tsc --noEmit -p tsconfig.json`, `npm run build`, and your lint.

Guardrails: don't add a dependency, a token, a `forRoot()`, logging, a clock read or a `try`/`catch` (each has a failing test). If you change a signature, update the `create-zod-dto.types.spec.ts` fixtures (the only thing that checks types). **Mutation-test any new guard:** break the invariant on purpose and confirm a test fails. Re-run the WebSocket probe when upgrading `@nestjs/*`. Test on **Windows** if you touch anything path-related.

---

## 18. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| An invalid body returns 201 / reaches the handler | The parameter is not a DTO class (interface, plain class, `import type`, an array type), or `ValidationModule` is not imported | Type it with a DTO (value import); run the audit (section 13) |
| `assertRouteInputsValidated` says "No ZodValidationPipe is registered" | `ValidationModule` missing from `AppModule` | Import it once in `AppModule` (or pass `requireGlobalPipe: false` if you wire the pipe yourself) |
| A validation failure is a 500, not a 400 | `ErrorsModule` is not imported (nothing maps the `ZodError`) | Import `ErrorsModule` in `AppModule` |
| Every request without `?page=` is a 400 | (old behavior) `queryInt` default outside its bounds | It now throws at startup: fix the declaration |
| `?flag=false` behaves like `true` | `z.coerce.boolean()` | `queryBoolean()` |
| A date is wrong (1970, or March 3 instead of Feb 31) | `z.coerce.date()` | `isoDate()` / `isoDateTime()` |
| A string with a newline or NUL is stored or breaks the DB | A bare `z.string()` | `text({ max })` |
| The audit reports `unbounded-array` on `z.array(x).max(n)` | A bare `.max()` is not a bound | `boundedArray(x, n)` |
| My own `ZodError` (or `validate()` on a request body) is a 500, not a 400 | Only the pipe flags a `ZodError` as request-origin (E-V23); anything else is treated as an application defect | Declare a DTO and let the pipe validate the request |
| A WebSocket handler receives an invalid payload | The gateway has no `@UsePipes(ZodValidationPipe)` | Add it (and `@UseFilters(WsExceptionFilter)`) |
| `TS2509: Base constructor return type ... is not an object type` | A top-level union passed to `createZodDto` | Nest it under `z.object()` |
| `.partial()` / `.extend()` does not compile | Called after `.refine()` / `.superRefine()` | Build variants from the base object, refine last |
| `TypeError: X is marked isZodDto but carries no Zod schema` | A hand-written or mocked class with `isZodDto = true` | Declare it with `createZodDto(schema)` |
| `npm test -- validation` shows 13 suites and one hangs | The filter also matches `cache.invalidation.spec.ts`, and the app audit boots your whole `AppModule` | Use `jest src/infrastructure/validation/`; run the app audit separately |

---

## 19. Compatibility and environment

| | |
|---|---|
| Zod | **3.25.76** (root `'zod'` is the v3 API; message wording is v3) |
| NestJS | 11.x (verified on 11.2.7); `@nestjs/platform-express` → Express 5 (repeated query keys arrive as arrays) |
| TypeScript | `^5.7` (verified on 5.9.3); `module`/`moduleResolution: nodenext`, `isolatedModules`, `emitDecoratorMetadata`, `experimentalDecorators` |
| Jest | 30 with ts-jest 29.4 (transpile-only) |
| Not available in-repo | `@nestjs/websockets` (Realtime's dependency) |
| Zod 4 | Zod 3 is the maintenance line; Zod 4 is reachable via the `zod/v4` subpath in 3.25.x. The module is a leaf, so a migration is contained, but every domain imports `z` directly: decide a window before domains multiply. |

**Last verified:** 26 Oct 2026 in a sandbox with the whole `infrastructure/` folder: Validation 12 suites / 386 tests and Errors 10 suites / 133 tests green; `tsc --noEmit` clean for the module; 15 of 15 injected regressions caught. **Not verified in that sandbox:** your real `AppModule`, your ESLint/Prettier configuration, `nest build`, and a Windows run. Run section 14.1 on your machine to close those out.
