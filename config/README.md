# Config Module

> **Layer 0 — Foundation** · `src/infrastructure/config/` · Spec: *Config Infrastructure Module — Specification v9*
>
> The single source of truth for every setting in the system: loaded once, validated completely, frozen, and exposed through a typed, namespaced, read-only API.

| | |
|---|---|
| **Depends on** | Nothing in the project (only `@nestjs/common`, `zod`, `dotenv`) |
| **Depended on by** | Every other module |
| **Public entry point** | `config/index.ts` — nothing else is importable from outside the module |
| **Fails how** | Fast and completely: *every* configuration error is reported at once, then the process exits |

---

## Table of Contents

1. [Overview](#1-overview)
2. [Quick Start](#2-quick-start)
3. [Architecture](#3-architecture)
4. [Configuration Sources](#4-configuration-sources)
5. [Schemas & Validation](#5-schemas--validation)
6. [Secrets](#6-secrets)
7. [Hot-Reload](#7-hot-reload)
8. [Public API Reference](#8-public-api-reference)
9. [Integration Guide — For Future Modules](#9-integration-guide--for-future-modules)
10. [Extending the Config Module](#10-extending-the-config-module)
11. [Observability](#11-observability)
12. [Troubleshooting](#12-troubleshooting)
13. [Implementation Notes & Deviations From the Spec](#13-implementation-notes--deviations-from-the-spec)
14. [Requirements & Dependencies](#14-requirements--dependencies)

---

## 1. Overview

### What it does

The Config module answers exactly one question:

> **"What values does the system need to run?"**

It does **not** answer *"how should those values be used?"* — that belongs to the consuming module. Config never contains business logic, business defaults, or derived business values.

Concretely, it:

- **Loads** settings from multiple sources (process environment, `.env` files, test overrides) and merges them by a strict precedence order.
- **Validates** everything at startup against Zod schemas that every other module registers for its own namespace — and reports **all** errors in a single message, not one at a time.
- **Freezes** the result into an immutable, deeply-frozen snapshot. There is no `set()` on the public API.
- **Protects secrets**: tracks where every value came from (*provenance*), blocks literal secrets committed to files in production/staging, redacts secret values from every error message, and exposes no "dump everything" method.
- **Hot-reloads** a tiny explicit whitelist (`logging.level`, `rateLimit.*`) by atomically swapping the snapshot; everything else is immutable for the process lifetime.
- **Exposes observability** (health + metrics) as plain synchronous *pull* methods, so Config never depends on the Health or Metrics modules.

### Key properties

| Property | What it means for you |
|---|---|
| **Fail fast, fail completely** | A bad config never reaches a running request. You see every problem in one run. |
| **Typed & namespaced** | `config.getNamespace<RedisConfig>('redis')` — one object per module, typed from your own Zod schema. |
| **Immutable by default** | Everything you read is deep-frozen. Only the two whitelisted paths can change at runtime. |
| **Explicit, never inferred** | Which fields are secret, and which paths are hot-reloadable, are *declared metadata* — never guessed by inspecting schemas. |
| **No dependency on Logger/Tracing** | Config boots before them. Pre-Logger output goes to `process.stderr`; later notices go through one optional callback. |
| **Inversion of control for registration** | Modules hand Config their schema (`forFeature`). Config never imports, scans, or reflects over other modules. |

### What it is *not*

- Not a feature-flag system (flags are out of Config's hot-reload scope).
- Not a secret manager (it consumes secrets; it does not store or rotate them).
- Not a per-tenant settings store (tenant settings are *data*, not *config*).
- Not an admin UI, and not a place for business rules.

---

## 2. Quick Start

### 2.1 Bootstrap the application

`ConfigModule.forRoot()` is imported **once**, in `AppModule`. It is a `@Global()` module, so `CONFIG_SERVICE` is injectable everywhere without re-importing it.

```ts
// app.module.ts
import { Module } from '@nestjs/common';
import { ConfigModule } from './infrastructure/config';

@Module({
  imports: [
    ConfigModule.forRoot({}),   // defaults: .env files + process.env, no hot-reload
    // ...every other module, each registering its own namespace via forFeature()
  ],
})
export class AppModule {}
```

### 2.2 Provide the minimum environment

The built-in `app` namespace has three required values. Without them the application will not start:

```bash
# real OS environment variable (or any .env file):
NODE_ENV=development                 # development | staging | production | test   (no "dev"!)
APP__NAME=my-app
APP__FRONTEND_URL=http://localhost:5173
```

### 2.3 Read a value

```ts
import { Inject, Injectable } from '@nestjs/common';
import { CONFIG_SERVICE, type ConfigService, type AppConfig } from './infrastructure/config';

@Injectable()
export class SomeService {
  constructor(@Inject(CONFIG_SERVICE) private readonly config: ConfigService) {
    const app = this.config.getNamespace<AppConfig>('app');   // preferred: whole typed namespace
    const port = this.config.get<number>('app.port');          // single value (type is a caller assertion)
    if (this.config.isProduction()) { /* ... */ }
  }
}
```

> For registering **your own** namespace (the normal case for every new module), jump to [§9 Integration Guide](#9-integration-guide--for-future-modules).

---

## 3. Architecture

### 3.1 Position in the stack

```
Layer 0 — Foundation
├── Config     ← this module — depends on nothing
├── Tracing    ← independent sibling
└── Logger     ← depends on Config (reads its own settings from it)
```

**Dependency direction is one-way.** Every module depends on Config; Config depends on none of them.

**Registration ≠ dependency.** Consumers call `ConfigModule.forFeature()` / `registry.registerSchema()` / `registry.registerCrossValidation()` to *hand Config* their schema and rules. Config also invokes callbacks handed to it (`onChange`, `onNotice`). These are inversion-of-control hand-offs: higher layers deliver implementations to the lower layer; the lower layer never reaches up. Config does **not** import, discover, or reflect over any registering module.

### 3.2 Module layout

```
src/infrastructure/config/
├── index.ts                    # PUBLIC surface — the only importable file from outside
├── config.port.ts              # Public interfaces, option types, error classes
├── config.tokens.ts            # DI tokens (3 public, the rest internal)
├── config.module.ts            # forRoot() / forFeature() — wiring only
├── config.initializer.ts       # The boot pipeline — the ONE process.exit(1) call site
├── config.service.ts           # ConfigService implementation (read side)
│
├── schema/
│   ├── registry.ts             # ConfigRegistry impl: schemas, secretPaths, cross-validation, seal()
│   ├── primitives.ts           # portSchema, durationSchema, csvArray, booleanSchema, ...
│   ├── app.schema.ts           # `app.*` — the only namespace Config itself owns
│   ├── schema-paths.ts         # Best-effort enumeration of a schema's known leaf paths
│   └── secret-paths.ts         # secretPaths expansion, secret-leaf collection, scrub()
│
├── sources/
│   ├── config-source.port.ts   # ConfigSource contract + provenance types
│   ├── env.source.ts           # process.env                       (origin: process.env)
│   ├── dotenv.source.ts        # .env / .env.{NODE_ENV} / *.local  (committed-file | local-file)
│   ├── static.source.ts        # staticSource() — tests            (origin: test-override)
│   ├── file-reference.ts       # <KEY>_FILE convention for multiline secrets
│   └── dotenv-lint.ts          # Rejects ambiguous unquoted `#` in .env values
│
├── pipeline/
│   ├── config.loader.ts        # Steps 1–3: Load → Parse → Merge
│   ├── config.validator.ts     # Step 4: per-namespace + cross-namespace validation
│   ├── config.guards.ts        # Step 5: production secret guard
│   ├── config.error-format.ts  # Env-var-named, redacted error lines + failure banner
│   └── config.suggestions.ts   # "did you mean …?" for unused variables
│
├── secrets/
│   ├── secret.resolver.port.ts # SecretResolver contract (no adapter ships yet)
│   └── secret.resolution.ts    # Step 6: resolve vault:// / aws-secrets:// references
│
├── hot-reload/
│   ├── hot-reload.whitelist.ts # Whitelist grammar + matching
│   ├── hot-reload.manager.ts   # Watches sources, drives validate → swap → notify
│   ├── hot-reload.swap.ts      # Atomic snapshot swap planning
│   └── hot-reload.listeners.ts # onChange / onNamespaceChange registry
│
├── store/config.store.ts       # Frozen snapshot holder (atomic swap, configVersion)
├── observation/config.observation.ts   # getHealth() / getMetricsSnapshot()
├── notices/config.notice.ts    # onNotice dispatch + process.stderr fallback
├── util/
│   ├── env-name.ts             # ENV_NAME ⇄ dotted.path conversion
│   ├── object.ts               # deepFreeze, deepEqual, setDeep, flattenLeafPaths
│   └── clock.ts                # The single place Config reads the system clock
└── testing/test-utils.ts       # Internal test helpers (NOT exported)
```

### 3.3 The boot pipeline

Everything below happens **once**, during Nest provider initialization, before any consumer can read a value. `CONFIG_SERVICE` only resolves *after* the pipeline succeeds — so a module that injects `CONFIG_SERVICE` can never observe a half-loaded config.

```
 Nest builds the module graph
   └─ each ConfigModule.forFeature(...) registrar runs → registry.registerSchema(...)
        (the built-in `app` namespace is pre-registered)
                    │
                    ▼
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │ 1. LOAD     every source reads in parallel, in ITS OWN native key format.     │
 │             Each value is tagged with provenance (origin). No transforms.     │
 │             critical source failed → error   |   optional source failed → warn│
 ├──────────────────────────────────────────────────────────────────────────────┤
 │    ── registration barrier (one macrotask) → registry is SEALED ──            │
 │       late registerSchema() calls now throw                                   │
 ├──────────────────────────────────────────────────────────────────────────────┤
 │ 2. PARSE    native keys → dotted paths  (DATABASE__POOL__MAX → database.pool.max)│
 │             Whitespace trimmed, EXCEPT on secret paths.                       │
 │ 3. MERGE    one winning value per path, by origin rank (see §4.6)             │
 ├──────────────────────────────────────────────────────────────────────────────┤
 │ 4. VALIDATE 4a. each namespace's Zod schema   (all namespaces, all errors)    │
 │             4b. cross-field rules inside a namespace (superRefine)            │
 │             4c. cross-namespace rules — only if every namespace passed        │
 │             any failure → collect EVERYTHING → banner → exit                  │
 ├──────────────────────────────────────────────────────────────────────────────┤
 │ 5. GUARDS   production/staging secret rules, checked against the RAW value    │
 │             + its provenance (before resolution, before defaults)             │
 │ 6. WARNINGS unknown variables ("did you mean…?"), defaults used in production │
 ├──────────────────────────────────────────────────────────────────────────────┤
 │ 7. RESOLVE  secret references (vault://…) — only if a SecretResolver exists   │
 │ 8. FREEZE   deep-freeze the snapshot, commit to the store, mark loaded        │
 │ 9. WATCH    start hot-reload sources (only if enabled)                        │
 └──────────────────────────────────────────────────────────────────────────────┘
                    │
                    ▼
        CONFIG_SERVICE becomes available → every consumer module boots
```

**Why this order matters**

- **Validate before resolving secrets.** Fail-fast stays fast (no network call for an app that is going to abort anyway).
- **Guards run on the raw value + provenance.** Resolution and Zod defaults would otherwise erase the difference between *"a real secret injected by the orchestrator"* and *"someone hard-coded a password in a committed file"*.
- **Cross-namespace rules only run when every namespace is individually valid**, so a rule can safely assume every namespace it reads is structurally correct.

**On failure** the pipeline prints a single banner to `stderr` and — by default — calls `process.exit(1)`:

```
❌ ConfigModule — configuration errors detected:
  • DATABASE__PORT: expected number, received string "abc" (env vars are always strings — check for stray quotes)
  • DATABASE__POOL__MAX: Number must be less than or equal to 100
  • REDIS__HOST: required (env var not set)
  • TOKENS__PROFILES[0].secretRef: value is too short (received [REDACTED])

Application startup aborted.
```

With `exitOnValidationFailure: false` (tests), the same information is thrown as a `ConfigValidationError` whose `.errors` array holds each line.

### 3.4 The registration barrier (important for module authors)

Schemas must be registered **before** validation starts, and the registry is **sealed** right after the Load step. The mechanism: the initializer waits one macrotask (`setImmediate`) after Load so every registrar that only needs microtask progress has finished. Consequences:

- A `forFeature()` registration is synchronous and always in time.
- A custom registrar provider (e.g. for cross-validation) must **inject only `CONFIG_REGISTRY`** (never `CONFIG_SERVICE`, which resolves *after* the pipeline) and must **register synchronously** — no `await` on I/O before registering.
- Registering after the seal throws `ConfigRegistrationError`. There is no lazy or runtime schema registration.

### 3.5 The snapshot & store

The validated config lives in one **deeply-frozen snapshot object** held by `ConfigStore`. Reads always go to *whichever snapshot is current at call time*. A hot-reload builds a **new** frozen snapshot and atomically swaps the reference (and bumps `configVersion`); the old snapshot is never mutated. A concurrent reader therefore sees either the fully-old or the fully-new state — never a half-applied update.

> **Stale-reference contract.** The object you get from `getNamespace()` is a point-in-time frozen copy. It does not update itself. Holding it across a hot-reload means reading stale values — see [§7.4](#74-the-consumer-contract-read-fresh-or-subscribe).

---
## 4. Configuration Sources

A **source** is anything that can produce raw `key → string` values. Every raw value is stored together with its **provenance** — *where it came from* — and that provenance travels through the whole pipeline. It is what makes the production secret guard possible ([§6.2](#62-the-production-guard)).

```ts
interface ConfigSource {
  readonly name: string;                 // 'environment' | 'dotenv' | 'static' | ... (also what hotReload.sources matches)
  readonly critical: boolean;            // failing to load: fatal (true) or degrade (false)
  readonly keyFormat?: 'env' | 'dotted'; // 'env' (default): ENV_NAMES → §4.1 algorithm; 'dotted': keys are already paths
  readonly watchEnvironments?: readonly Environment[];  // where watch() may run at all (omitted = any)
  load(): Promise<Record<string, RawValueWithProvenance>>;
  watch?(cb: (updates: Record<string, RawValueWithProvenance>) => void): Unsubscribe;
  health(): Promise<SourceHealth>;
}

interface RawValueWithProvenance {
  value: string;
  origin: 'process.env' | 'committed-file' | 'local-file' | 'remote' | 'test-override';
  viaFile?: boolean;                     // internal marker: value was read through a <KEY>_FILE reference
}
```

`load()` returns values **untransformed**, in the source's own native key format. It never converts names to dotted paths, never splits CSV, never parses JSON — those happen in Parse and inside the schemas respectively, so each transformation has exactly one owner.

### 4.1 Environment variable naming

Variable names map to dotted paths with one deterministic algorithm:

1. Split the name on `__` (**double** underscore). Each segment is one path level.
2. Convert each segment `SCREAMING_SNAKE_CASE → camelCase` (single `_` is a word boundary inside a segment).
3. Join with `.`.

| Environment variable | Dotted path |
|---|---|
| `DATABASE__POOL__MAX` | `database.pool.max` |
| `RATE_LIMIT__DEFAULT__TTL_SECONDS` | `rateLimit.default.ttlSeconds` |
| `NOTIFICATIONS__TWILIO__ACCOUNT_SID` | `notifications.twilio.accountSid` |
| `APP__FRONTEND_URL` | `app.frontendUrl` |
| `TOKENS__PROFILES` | `tokens.profiles` *(one JSON-array variable — see [§5.3](#53-authoring-patterns))* |
| **`NODE_ENV`** | **`app.env`** *(the one hard-coded exception — see below)* |

**Names that are never config keys** (ignored, so `PATH`, `HOME`, `npm_config_*` never pollute the config): lower-/mixed-case names (`npm_config_x`, `Database__Url`), and names with empty segments or segments starting/ending with `_` (`A__`, `DATABASE____X`, `DATABASE__POOL__`).

**A name without `__` can never belong to a namespace.** Namespaces are single `camelCase` segments, and a key lives *under* one. `PORT` becomes the path `port`, which no schema declares, so it is never read by anything. Always write `MODULE__KEY`.

**`NODE_ENV` is the single source of truth for the environment.**

- It maps to `app.env` and is never derived from `APP_ENV` or anything else.
- There is no silent default — a missing `NODE_ENV` fails startup in every environment.
- Accepted values are exactly `development | staging | production | test`. **`dev` is rejected.**
- Setting `APP__ENV` is ignored with an `ignored-app-env` warning — use `NODE_ENV`.

> ### ⚠️ Naming gotcha: camelCase keys with "one-word" spellings
>
> The mapping is not invertible for keys whose words a human would write as one. For a schema key `pubSubDb`:
>
> | Variable | Resolves to | Matches `pubSubDb`? |
> |---|---|---|
> | `REDIS__PUB_SUB_DB` | `redis.pubSubDb` | ✅ |
> | `REDIS__PUBSUB_DB` | `redis.pubsubDb` | ❌ — silently stripped by Zod |
>
> For an *optional* field with no default, a mistyped variable fails nothing — the setting is simply treated as unset. The **`unused var` warning** is then your only signal, and it carries a suggestion: `unused var: REDIS__PUBSUB_DB — did you mean REDIS__PUB_SUB_DB?`. **When you name a schema key, choose a spelling whose env-var form is obvious** (`pubSubDb`, not `pubsubDb`), and put the exact variable name in your module's docs and `.env.example`.

### 4.2 `EnvironmentConfigSource` — `process.env`

| | |
|---|---|
| name / origin | `environment` / `process.env` |
| critical | **yes** |
| Purpose | CI/CD- and orchestrator-injected values, including **injected secrets** (e.g. a Kubernetes `Secret` mounted as an env var) |

This is the *only* legitimate delivery path for literal secrets in `staging` / `production`.

### 4.3 `DotenvConfigSource` — `.env` files

| | |
|---|---|
| name | `dotenv` |
| critical | **yes** (an unreadable or unparseable `.env*` is a fatal misconfiguration) |
| Directory | `process.cwd()` |

Files, in increasing precedence (missing files are normal and skipped):

| File | Origin | Intended use |
|---|---|---|
| `.env` | `committed-file` | Shared **dev-only** defaults. Never real secrets. |
| `.env.{NODE_ENV}` | `committed-file` | Per-environment structural overrides. Secret fields must be references, not literals. |
| `.env.local` | `local-file` | Gitignored personal overrides |
| `.env.{NODE_ENV}.local` | `local-file` | Gitignored, per-environment personal overrides |

`NODE_ENV` for choosing the suffix comes from the real environment, falling back to a `NODE_ENV=` line in `.env`.

**Hard rules of the loader**

- Files are parsed with `dotenv.parse()` and **never** `dotenv.config()`. `dotenv.config()` writes into `process.env`, which would re-label file values as `process.env` origin and silently defeat the production secret guard.
- **Inline comments are not supported, and an *unquoted* value containing `#` is rejected** with a precise message. `dotenv` would otherwise silently truncate the value at the first `#`:

  ```bash
  DB__URL=postgres://user:pa#ss@host/db   # ❌ rejected — dotenv would keep only "postgres://user:pa"
  DB__URL="postgres://user:pa#ss@host/db" # ✅ quoted: '#' is literal
  # a comment on its own line is fine                       ✅
  ```
- An explicitly empty value (`KEY=`) is **not** the same as a missing key — whether `""` is acceptable is up to the field's schema.
- `watch()` (used by hot-reload) is gated to `development` and `test`.

### 4.4 Multiline secrets — the `_FILE` convention

PEM keys and other multiline secrets are delivered **only** via a `*_FILE` variable pointing at a file:

```bash
NOTIFICATIONS__APNS__KEY_REF_FILE=/run/secrets/apns-key.pem
```

The loader reads the file and uses its contents as the value of `NOTIFICATIONS__APNS__KEY_REF`. There is deliberately **no** second path (literal `\n` unescaping): two working paths for one purpose is exactly the kind of ambiguity this module refuses to have.

- A secret containing a raw newline or an escaped `\n` sequence **fails** — in *every* environment, not only production — with `deliver multiline secrets via <NAME>_FILE only`.
- **Provenance follows the file's location:** a path **outside** the project working tree (`/var/run/secrets/…`, an orchestrator-mounted volume) is treated as `process.env`; a path **inside** the working tree is treated as `committed-file` and subject to the same production guard as any other committed literal.

### 4.5 `staticSource()` — for tests

```ts
export function staticSource(data: Record<string, unknown>): ConfigSource;
```

The only source **factory** exported from `index.ts` (the concrete `environment` and `dotenv` sources are internal). Keys use env-var naming; values are stringified (objects/arrays are `JSON.stringify`-ed — convenient for JSON-blob variables like `TOKENS__PROFILES`). Origin is `test-override`, the highest precedence. `undefined` and `null` values are skipped. See [§9.8](#98-testing-your-module).

### 4.6 Precedence

When several sources provide the same path, the winner is decided by **origin rank** (highest wins). Equal rank → the later source in the list wins.

| Rank | Origin | Typical source |
|---|---|---|
| 5 (highest) | `test-override` | `staticSource()` |
| 4 | `process.env` | `EnvironmentConfigSource`, `_FILE` outside the repo |
| 3 | `remote` | Remote source (deferred) |
| 2 | `local-file` | `.env.local`, `.env.{NODE_ENV}.local` |
| 1 | `committed-file` | `.env`, `.env.{NODE_ENV}` |
| — | *schema `.default()`* | Applied during validation, only where no source supplied a value |

In short: **test overrides ▸ real environment ▸ local files ▸ committed files ▸ schema defaults.**

### 4.7 Source criticality

| Source | `critical` | If it fails to load |
|---|---|---|
| `environment` | yes | Boot is blocked; the error joins the aggregate error list |
| `dotenv` | yes | Same |
| `static` | yes | Same (test is broken) |
| Remote *(deferred)* | no | Degrades to "hot-reload paused"; `health.sources[].healthy = false`; an `optional-source-unavailable` warning is emitted |

---

## 5. Schemas & Validation

Every module describes **its own** settings with a Zod schema and registers it under a namespace. Config owns the *mechanism*; each module owns the *shape*.

### 5.1 Namespaces

A namespace is a single `camelCase` identifier (`/^[a-z][a-zA-Z0-9]*$/`): `redis`, `database`, `rateLimit`. Registering the same namespace twice throws `ConfigRegistrationError` — there is no merge and no last-write-wins. A genuinely different shape is a different namespace.

The one namespace Config itself registers is **`app`**:

| Key | Type | Required | Notes |
|---|---|---|---|
| `app.env` | `'development' \| 'staging' \| 'production' \| 'test'` | ✅ | From `NODE_ENV` |
| `app.name` | `string` | ✅ | |
| `app.frontendUrl` | `string (url)` | ✅ | Held as data only; consumed by the domain layer |
| `app.port` | port | – | Default `3000` |
| `app.instanceId` | `string` | – | No default, never derived (Config never calls `os.hostname()`); set it explicitly, e.g. `APP__INSTANCE_ID=$HOSTNAME`. Logger omits it if unset |

`app.env` drives `isProduction()`, the production secret guard, and every environment-dependent cross-namespace rule — which is why Config cannot delegate it.

### 5.2 Primitive schemas

Exported from `index.ts`; use these instead of re-inventing parsing in every module.

| Primitive | Accepts | Output | Notes |
|---|---|---|---|
| `portSchema` | `"5432"`, `5432` | `number` | `z.coerce.number().int()`, `1…65535` |
| `numberSchema` | `"30000"`, `30000` | `number` | Env vars are always strings; this converts them. Rejects `""` / non-numeric |
| `booleanSchema` | `true`/`false`/`1`/`0` (any case) | `boolean` | **Never use `z.coerce.boolean()`** — it turns the string `"false"` into `true` |
| `durationSchema` | `"900s"`, `"30d"`, `"2h"`, `"15m"`, `"1500ms"` | **`number` of seconds** | `"30d"` → `2592000`, `"1500ms"` → `1.5`. Integer + unit only (`"1.5h"` fails) |
| `csvArray(item)` | `"a, b ,c"` | `string[]`/`T[]` | The only place commas become arrays. Items are trimmed; `""` → `[]` |
| `mimeSchema` | `"image/jpeg"` | `string` | Validated against a MIME-shape regex |
| `secretValueSchema` | any non-empty string | `string` | Shape only — secrecy is declared via `secretPaths` ([§6.1](#61-declaring-secrets--secretpaths)) |

> **`durationSchema` yields seconds, always.** If your module expects milliseconds, either name the key `*Ms` and use `numberSchema` with an explicit unit in the name, or convert (`* 1000`) at the point of use. Don't mix the two conventions inside one namespace.

> `csvArray(z.string())` accepts empty items (`"a,,b"` → `['a','','b']`). Use `csvArray(z.string().min(1))` or `csvArray(z.url())` to reject them.

### 5.3 Authoring patterns

**Nested objects, defaults, and optional fields**

```ts
export const redisConfigSchema = z.object({
  host: z.string().min(1),                       // required — no default
  port: portSchema.default(6379),                // defaulted
  password: secretValueSchema.optional(),        // optional secret
  keyPrefix: z.string().min(1),                  // required on purpose: no safe shared default
  tls: z.object({ enabled: booleanSchema.default(false) }).prefault({}),
});
export type RedisConfig = z.infer<typeof redisConfigSchema>;
```

**Defaults policy.** Any default must be a *development-friendly* value that a staging/production deployment is expected to override. A value that would be actively **wrong** in production (anything environment-named, like a key prefix `"prod"`) should be **required with no default**. When a default *does* silently apply in production, Config emits a `default-in-production` warning listing the affected paths.

**Conditional requirements — `superRefine` or `discriminatedUnion`, never a blind `.optional()`**

```ts
const clusterSchema = z.object({
  enabled: booleanSchema.default(false),
  nodes: csvArray(z.string().min(1)).optional(),
}).superRefine((c, ctx) => {
  if (c.enabled && !c.nodes?.length)
    ctx.addIssue({ code: 'custom', path: ['nodes'], message: 'cluster enabled but nodes is empty' });
});

const searchSchema = z.discriminatedUnion('engine', [
  z.object({ engine: z.literal('opensearch'), node: z.url(), password: secretValueSchema.optional() }),
]);
```

**Arrays of objects — one JSON variable, parsed inside the schema**

Config never splits or parses a blob during Parse; the JSON parse happens *inside your schema*, so a malformed blob becomes a proper, variable-named validation error instead of a crash:

```ts
const jsonBlob = <T extends z.ZodType>(inner: T) =>
  z.string()
    .transform((raw, ctx) => {
      try { return JSON.parse(raw); }
      catch { ctx.issues.push({ code: 'custom', message: 'invalid JSON', input: raw }); return z.NEVER; }
    })
    .pipe(inner);

const tokensSchema = z.object({
  profiles: jsonBlob(z.array(profileSchema).min(1)),
});
// TOKENS__PROFILES=[{"name":"default",...}]
// registered with secretPaths: ['profiles[].secretRef', 'profiles[].refreshSecretRef']
```

Errors inside the blob are reported as `TOKENS__PROFILES[0].secretRef: …` — the blob's own variable name plus a JSON-pointer-style suffix.

### 5.4 Cross-namespace validation

Some rules depend on another namespace — most often `app.env`. They can't live in a single namespace's schema, so they are registered separately and run in step 4c, **after every namespace individually passed**:

```ts
registry.registerCrossValidation((ctx) => {
  const env = (ctx.config['app'] as AppConfig).env;
  if (env === 'production' && ctx.wasSupplied('redis.db')) {
    throw new ConfigValidationError('redis', 'REDIS__DB is dev-only, not allowed when NODE_ENV=production');
  }
});
```

- `ctx.config` — every namespace's already-validated, defaulted value, keyed by **namespace name** (`ctx.config['redis']`).
- `ctx.wasSupplied('redis.db')` — `true` only if a *source* actually provided the value (not a Zod default). Use this, not `!== undefined`, for "must not be explicitly set" rules.
- **Every** registered function runs on every pass; one throwing does not stop the others. All failures are collected.
- **Never interpolate a raw config value into the message** — `ctx.config` can hold unresolved literal secrets. Name the offending *variables*, not their values. (Config also scrubs known secret values from messages as a safety net, but don't rely on it.)

### 5.5 How errors are reported

Errors are presented by **environment-variable name**, because the person fixing the problem opens `.env`, not your schema.

| Case | Rendered as |
|---|---|
| Missing required value | `REDIS__HOST: required (env var not set)` |
| Wrong type | `DATABASE__PORT: expected number, received string "abc" (env vars are always strings — check for stray quotes)` |
| Constraint violation | `DATABASE__POOL__MAX: Number must be less than or equal to 100` |
| Inside a JSON blob | `TOKENS__PROFILES[0].secretRef: value is too short (received [REDACTED])` |
| Cross-namespace | Free text written by the rule's author — it should name every involved variable |

**Redaction is automatic and unconditional.** For any path declared in a namespace's `secretPaths`, the received value is never rendered, and Zod's own message is replaced by a safe one (Zod's enum/literal messages embed the received value). Known secret values are additionally scrubbed from every line as a final belt-and-braces pass — **values shorter than 4 characters are not scrubbed**, which is another reason secrets must be properly declared rather than relying on the scrub.

---
## 6. Secrets

Secrets are treated as ordinary *values* with extra rules. They live in the same frozen in-memory tree as everything else (a module that needs a real password to open a real connection gets the real value from `getNamespace()`), but every *introspection and failure surface* is secret-aware.

### 6.1 Declaring secrets — `secretPaths`

Which fields are secret is **explicit metadata**, never inferred. Config never walks Zod schema internals to guess — that is not stable across Zod versions and does not survive `.optional()`, `.transform()`, `.pipe()`, `.default()`, arrays or unions; a misclassification would silently disable the production guard with no error.

```ts
ConfigModule.forFeature('database', databaseSchema, {
  secretPaths: ['url'],
});
ConfigModule.forFeature('tokens', tokensSchema, {
  secretPaths: ['profiles[].secretRef', 'profiles[].refreshSecretRef'],
});
```

**Path syntax** (relative to the namespace): dot-separated identifiers; `[]` after a segment means "every element of this array" (`profiles[].secretRef`). An entry that doesn't match the syntax throws `ConfigRegistrationError` at registration (`expected e.g. "url" or "profiles[].secretRef"`).

Two **independent** concerns, deliberately decoupled:

| Concern | Mechanism |
|---|---|
| *What shape is this value?* | The Zod schema (`secretValueSchema`, a URL check, …) |
| *Is this value sensitive?* | `secretPaths` |

> ### ❗ The most dangerous mistake a module author can make
> Using `secretValueSchema` on a field **but forgetting to list it in `secretPaths`**. Nothing fails. The field simply gets *no* production guard, *no* redaction in errors, and *no* whitespace-preservation. Every field in your catalog marked `secret: yes` must appear in `secretPaths`, and nothing in `secretPaths` may be absent from the catalog. Verify both directions in your module's tests.

What `secretPaths` drives, and nothing else does:

- the production guard ([§6.2](#62-the-production-guard))
- redaction in validation errors ([§5.5](#55-how-errors-are-reported))
- `getConfigReport().secretRefs`
- whitespace handling (secret values are **not trimmed**)
- the rule that secret paths can never be hot-reloaded ([§7](#7-hot-reload))
- which fields are candidates for reference resolution ([§6.5](#65-secret-references--the-secretresolver-deferred))

### 6.2 The production guard

Runs in step 5 against each secret field's **raw value and its provenance** — before resolution and before defaults are considered. In `production` **and** `staging` ("strict" environments):

| Where the literal secret came from | `development` / `test` | `staging` / `production` |
|---|---|---|
| `process.env` (orchestrator-injected) | ✅ | ✅ **the legitimate path** |
| `_FILE` pointing outside the repo (mounted secret) | ✅ | ✅ |
| Committed file (`.env`, `.env.{NODE_ENV}`) | ✅ | 🛑 blocked |
| `.local` file | ✅ | 🛑 blocked (production has no reason to read one) |
| `vault://…` / `aws-secrets://…` **reference**, any origin | needs a resolver | needs a resolver |
| Reference, but **no matching resolver registered** | 🛑 blocked | 🛑 blocked |

A blocked secret is reported as:

```
TOKENS__PROFILES[0].secretRef: a literal secret was read from a committed file (dotenv) — in production secrets must be injected via process.env by the orchestrator, or given as a vault:// / aws-secrets:// reference (§9.2)
```

The guard also applies to secrets nested in a JSON blob: the whole blob variable is one input, so the blob's origin is what is checked.

Only *recognized* reference schemes (`vault`, `aws-secrets`, plus a registered resolver's prefix) count as references. A value like `postgres://user:pw@host/db` is a perfectly valid **literal** for `database.url`, which is why this isn't a generic `scheme://` check.

### 6.3 Redaction

- Validation errors never print the received value of a secret path; Zod's own message is replaced by a safe one (`value is too short (received [REDACTED])`).
- Every error line is additionally scrubbed of all known secret *values*. **This scrub ignores values shorter than 4 characters** — it is a safety net, not a substitute for declaring `secretPaths`.
- Cross-validation messages must still be authored without raw values ([§5.4](#54-cross-namespace-validation)).

### 6.4 Safe introspection

`getConfigReport()` is the **only** introspection method. There is no `dump()` / `inspect()` / "give me the whole tree" — that is precisely the surface that eventually leaks a secret. The report contains namespace names, key *names*, and `{ path, ref }` pairs for secrets that were resolved from references (never the resolved value; absent entirely for env-injected literals).

> **Operational note.** Because resolved secret values live in process memory, a crash dump or core dump is compromised material. Restrict access to dumps, or disable them in production.
>
> **Your responsibility as a consumer:** never log a whole namespace object that contains a secret (`logger.info('cfg', config.getNamespace('database'))`). Config protects *its* surfaces; it cannot protect what you do with the value after reading it.

### 6.5 Secret references & the `SecretResolver` *(deferred)*

No resolver adapter ships yet (the choice of secret manager is an open decision); today every secret arrives as an orchestrator-injected environment literal. The extension point exists and is fully wired:

```ts
interface SecretResolver {
  readonly prefix: string;                         // 'vault' | 'aws-secrets'
  resolve(reference: string): Promise<string>;     // e.g. "vault://secret/data/db#password"
  health(): Promise<SourceHealth>;
}
ConfigModule.forRoot({ secretResolver: myResolver });
```

How it behaves once supplied:

- Resolution happens **once, at startup**, in step 7 — never per request. Network calls happen nowhere else in this module.
- A value is resolved only if **both** hold: its path is in some namespace's `secretPaths` **and** it starts with the resolver's `prefix://`. A non-secret string that happens to start with `vault://` is never touched.
- Each resolution is bounded by a fixed **10-second timeout**; failures are collected into the normal aggregate error list (`<VAR>: could not resolve secret reference via "vault": …`).
- Resolved values replace the references in the frozen snapshot; the **reference strings** are kept for `getConfigReport().secretRefs`.
- Only one resolver can be registered.

> **Consequence of the pipeline order.** Schema validation (step 4) runs on the *reference string*, **before** resolution. A secret field that may legitimately hold a reference must therefore not carry a shape check the reference would fail (for example `startsWith('postgres://')` on `database.url`). Keep such fields permissive (`secretValueSchema`) once a resolver is in play.

---

## 7. Hot-Reload

> **Default posture: everything is immutable.** Hot-reload exists for exactly two cases — changing the log level in production without a restart, and tuning rate limits under attack.

### 7.1 The whitelist

| Path | Why |
|---|---|
| `logging.level` | Production debugging without a restart |
| `rateLimit.*` | Immediate protection tuning under active attack |

Grammar (deliberately tiny):

- An entry is an **exact dotted path** (`logging.level`) or a dotted prefix ending in **`.*`** (`rateLimit.*`) meaning that whole subtree, any depth.
- `.*` only as the trailing two characters. No leading `*`, no mid-path `*`, no `**`.
- **Array-element paths are never matchable.** Nothing under `tokens.profiles[]` (or any array) can be hot-reloaded.
- **A secret-marked path can never be hot-reloaded** — an update on one is rejected outright, regardless of the whitelist.
- Feature flags are **not** part of Config's hot-reload; the Feature Flags module owns dynamic flag delivery.

Verified behavior of `matchesWhitelist`:

| Path | Hot-reloadable? |
|---|---|
| `logging.level` | ✅ |
| `logging`, `logging.level.x` | ❌ |
| `rateLimit.default.max`, `rateLimit.login.ttlSeconds`, `rateLimit.default` | ✅ |
| `rateLimit` (bare namespace) | ❌ for `onChange` — use `onNamespaceChange('rateLimit', …)` |
| `database.pool.max`, `tokens.profiles[0].secretRef` | ❌ |

Adding to the whitelist is a **coordinated spec change**, not a runtime option: hot-reload re-validates only the owning namespace and does **not** re-run cross-namespace validation, so any new entry must first be confirmed to have no cross-namespace dependency.

### 7.2 Enabling it

Off unless you ask for it:

```ts
ConfigModule.forRoot({
  hotReload: {
    enabled: true,
    paths: ['logging.level', 'rateLimit.*'],   // optional; omitted = the whole whitelist; [] = NOTHING. Can only NARROW it, never widen
    sources: ['dotenv'],                        // optional filter, matched against ConfigSource.name
  },
});
```

- `paths` must be a subset of the whitelist, otherwise `forRoot` throws `ConfigRegistrationError`. `['logging.*']` is **not** valid (the whitelist entry is the exact leaf `logging.level`).
- `paths` is optional. **Omit it** for the full whitelist; a non-empty list narrows it; an explicit `paths: []` means *nothing is hot-reloadable* (it used to mean "everything" — the opposite of what an explicit empty list says).
- `pollIntervalMs` exists on the options type but is **reserved** for a future polling remote source; nothing reads it today.

**Where it actually works:**

| Environment | Effective? |
|---|---|
| `development`, `test` | ✅ via the dotenv file watch (edit a `.env*` file → change is picked up) |
| `staging`, `production` | ❌ **inert by design** — no watch-capable source exists yet, and a committed file is never a legitimate live-update channel. `getHealth().hotReloadActive` is honestly `false`. |

Building a remote source is what makes hot-reload effective in staging/production; there is no interim workaround.

### 7.3 What happens on an update

```
watched source reports a change
   │
   ├─ secret-marked path?            → REJECT   (notice: hot-reload-rejected, error)
   ├─ not matching the whitelist?    → IGNORE   (notice: hot-reload-ignored, warning — "restart required")
   │
   ▼  whitelisted, non-secret
re-validate ONLY the owning namespace (4a/4b; not 4c)
   ├─ invalid / key not declared by the schema → REJECT; the OLD value stays active
   ▼  valid
build a NEW fully-frozen snapshot (unchanged namespaces shared)  →  atomic reference swap  →  configVersion + 1
   │
   ▼
fire listeners synchronously, in registration order, only where the value actually changed
   (a throwing listener does NOT roll the swap back and does NOT stop the other listeners;
    it is reported as hot-reload-listener-error)
```

Notes:
- Only updated leaves are copied onto the previous namespace value, so unrelated fields (and any resolved secrets in the same namespace) are never re-derived from raw values.
- An update that does not change the value does not fire listeners (deep equality check).
- Removing a key from a watched file does not "unset" it at runtime; restart to drop a value.
- A hot-reload for a namespace nobody registered is rejected (`namespace "logging" is not registered — ignored`). Logger/Resilience must register their `logging` / `rateLimit` namespaces for this to work.

### 7.4 The consumer contract: read fresh, or subscribe

`onChange` is a *mechanism*, not a guarantee of effect. Any module that reads a whitelisted path **must not cache the value at construction**. Choose one:

**(a) Read fresh on every use** — simplest, and always correct:

```ts
canActivate(): boolean {
  const { max, ttlSeconds } = this.config.getNamespace<RateLimitConfig>('rateLimit').default; // fresh every call
  return this.store.tryConsume(key, ttlSeconds, max);
}
```

**(b) Subscribe and update your own state:**

```ts
@Injectable()
export class LogLevelManager implements OnModuleInit, OnModuleDestroy {
  private unsubscribe?: Unsubscribe;
  constructor(
    @Inject(CONFIG_SERVICE) private readonly config: ConfigService,
    @Inject(LOGGER_RUNTIME) private readonly logger: LoggerRuntime,
  ) {}

  onModuleInit() {
    this.logger.setLevel(this.config.get<LogLevel>('logging.level'));           // initial value
    this.unsubscribe = this.config.onChange<LogLevel>('logging.level', (level) => this.logger.setLevel(level));
  }
  onModuleDestroy() { this.unsubscribe?.(); }
}
```

Rules that follow from the implementation:

- The callback receives the **new value** at fire time. It is a frozen snapshot; do not keep it as "the config".
- `onChange` accepts any whitelisted path, including intermediate ones (`rateLimit.default`); `onNamespaceChange('rateLimit', cb)` receives the whole new namespace object.
- Subscribing to a non-whitelisted path (or `onNamespaceChange` for a namespace containing none) **throws `ConfigRegistrationError` synchronously** — a misconfigured listener is caught at boot instead of being silently dead.
- Subscription is validated against the *project* whitelist, not your narrowed `hotReload.paths`. If you narrowed `paths`, a listener on a path you excluded is accepted but will never fire.
- Always keep and call the returned `Unsubscribe` on shutdown.
- **Test the effect, not the mechanism**: assert that emitted log output / the enforced limit actually changed after a simulated update, not merely that your callback fired ([§9.8](#98-testing-your-module)).

---

## 8. Public API Reference

Everything below is exported from `config/index.ts`. Nothing else may be imported from outside the module (enforced by `boundary.spec.ts`).

### 8.1 `ConfigService` — the read side

Inject with `@Inject(CONFIG_SERVICE) config: ConfigService`.

| Method | Behavior |
|---|---|
| `get<T>(path)` | Typed read by dotted path. **Throws `ConfigMissingError`** if the path was never registered by any schema, **or** it is registered but has no value. It never returns `undefined`. |
| `get<T>(path, default)` | Same, but returns `default` when a *registered* path is genuinely absent. **Still throws for an unregistered path** — a default does not excuse a typo. A legitimate `null` is a present value and is returned as-is. |
| `has(path)` | `true` iff registered **and** currently defined (an explicit `null` counts). `false` both for "never registered" and "registered but absent" — it intentionally does not distinguish. **Never throws.** |
| `getNamespace<T>(ns)` | The whole namespace as a deep-frozen typed object. Throws `ConfigMissingError` if never registered. **The recommended default.** |
| `isProduction()` | `true` iff `app.env === 'production'`. (`staging` is *not* production here, though the secret guard treats both as strict.) |
| `getEnvironment()` | `'development' \| 'staging' \| 'production' \| 'test'` |
| `onChange<T>(path, cb)` | Subscribe to a whitelisted path. Returns `Unsubscribe`. See [§7.4](#74-the-consumer-contract-read-fresh-or-subscribe). |
| `onNamespaceChange<T>(ns, cb)` | Subscribe to a namespace containing a whitelisted path. |
| `getConfigReport()` | `{ namespaces, keys, secretRefs, configVersion? }` — names only, never values. |
| `getHealth()` | Synchronous pull for the Health module ([§11](#11-observability)). |
| `getMetricsSnapshot()` | Synchronous pull for the Metrics module ([§11](#11-observability)). |

> **`get<T>()` is a caller assertion, not type inference.** `config.get<number>('database.host')` compiles and returns whatever the schema produced (a string). The schema is the source of truth; TypeScript does not cross-check your `T`. Prefer `getNamespace<DatabaseConfig>('database')` with a type derived from your own schema via `z.infer`.
>
> **There is no `set()`.** Mutation only ever happens through the internal hot-reload swap. There is also no `get(path) ?? fallback` pattern: single-argument `get` throws instead of returning `undefined`.

### 8.2 `ConfigRegistry` — the write side (registration only)

Inject with `@Inject(CONFIG_REGISTRY)`. Reading always goes through `ConfigService`. Both methods must be called **before the registry is sealed** ([§3.4](#34-the-registration-barrier-important-for-module-authors)).

| Method | Purpose |
|---|---|
| `registerSchema(namespace, schema, options?)` | Register a namespace. Throws on a duplicate or malformed namespace. `options.secretPaths` declares secrets; `options.description` is informational. |
| `registerCrossValidation(fn)` | Register a rule that runs after every namespace individually passed. `fn(ctx)` throws `ConfigValidationError` to fail. |

You will almost never call these directly — `ConfigModule.forFeature()` is sugar over `registerSchema()`.

### 8.3 `ConfigModule`

```ts
ConfigModule.forRoot(options: ConfigModuleOptions): DynamicModule
ConfigModule.forFeature<T>(namespace: string, schema: ZodType<T, ZodTypeDef, unknown>, options?: RegisterOptions): DynamicModule
```

`forRoot` is `@Global()`. It exports only `CONFIG_SERVICE`, `CONFIG_REGISTRY`, `CONFIG_OPTIONS`; every internal provider stays private. `forFeature` requires `forRoot` to already be in the module graph; if not, Nest raises its standard "provider not found" error for `CONFIG_REGISTRY` at graph-construction time.

**`ConfigModuleOptions`**

| Option | Default | Meaning |
|---|---|---|
| `sources` | `[dotenv, environment]` | **Replaces** the default source list entirely when given (and the concrete default sources are not exported). Use `[staticSource(...)]` in tests. |
| `hotReload` | disabled | See [§7.2](#72-enabling-it) |
| `onNotice` | JSON line on `process.stderr` | Single channel for every warning/notice ([§11.3](#113-notices)) |
| `exitOnValidationFailure` | `true` | `true`: print banner, `process.exit(1)`. `false`: throw `ConfigValidationError` (use in tests). This is the module's only `process.exit` call site. |
| `secretResolver` | none | The single `SecretResolver` ([§6.5](#65-secret-references--the-secretresolver-deferred)) |
| `legacyEnvVars` | `[]` | Legacy flat variable names exempt from the `unused var` warning during migration |
| `strictUnknown` | `true` in staging/production, `false` in development/test | A `NAMESPACE__KEY`-shaped variable that no registered schema consumes (almost always a typo — `APP__PROT`) **fails the boot** instead of warning, with an exact did-you-mean when the only difference is underscores. `legacyEnvVars` is the allow-list for documented exceptions. `OTEL_*` / `TRACING_*` are owned by the Tracing module and are never reported. |

### 8.4 Exports

```ts
// Values
ConfigModule, staticSource,
CONFIG_SERVICE, CONFIG_REGISTRY, CONFIG_OPTIONS,           // DI tokens
portSchema, numberSchema, booleanSchema, durationSchema,
csvArray, mimeSchema, secretValueSchema,                    // primitives
ConfigMissingError, ConfigValidationError, ConfigRegistrationError,

// Types
ConfigService, ConfigRegistry, ConfigModuleOptions, RegisterOptions, HotReloadOptions,
CrossValidationContext, CrossValidationFn,
ConfigNotice, ConfigNoticeLevel, ConfigReport, ConfigHealth,
ConfigMetricsSnapshot, ConfigMetricSample, ConfigHistogramSample,
Environment, Unsubscribe, AppConfig,
ConfigSource, ConfigValueOrigin, RawValueWithProvenance, SourceHealth, SecretResolver,
```

### 8.5 DI tokens

| Token | Public | Provides |
|---|---|---|
| `CONFIG_SERVICE` | ✅ | `ConfigService` |
| `CONFIG_REGISTRY` | ✅ | `ConfigRegistry` (registration surface) |
| `CONFIG_OPTIONS` | ✅ | The `ConfigModuleOptions` passed to `forRoot` |
| `CONFIG_SOURCES`, `CONFIG_INITIALIZER`, `CONFIG_LOADER`, `CONFIG_VALIDATOR`, `CONFIG_STORE`, `SECRET_RESOLVER`, `CONFIG_OBSERVATION`, `CONFIG_NOTIFIER`, `CONFIG_LISTENERS` | ❌ internal | Never import them. Constructing a rogue `ConfigService` from raw sources would bypass the registry. |

Tokens are plain `Symbol()` (never `Symbol.for()`), per the project-wide DI rule.

### 8.6 Errors

| Error | Thrown when |
|---|---|
| `ConfigMissingError` | `get()`/`getNamespace()` on an unregistered path/namespace, or a registered path with no value. Has `.path` and `.reason: 'unregistered' \| 'absent'`. |
| `ConfigValidationError` | Boot validation failed (when `exitOnValidationFailure: false`), or a cross-validation rule failed. Has `.namespace` and `.errors: readonly string[]` (every individual line, for aggregated boot failures). |
| `ConfigRegistrationError` | Misuse that is a hard error rather than silent behavior: duplicate/malformed namespace, registering after the seal, invalid `secretPaths` syntax, `onChange` on a non-whitelisted path, `hotReload.paths` outside the whitelist, hot-reload update on a secret path. |

---
## 9. Integration Guide — For Future Modules

This section is the practical manual for anyone building a new **infrastructure** or **domain** module. It assumes you have read [§2](#2-quick-start) and want to know exactly what to do.

### 9.1 The checklist

Every module that needs settings does these things, in this order:

| # | Step | Where |
|---|---|---|
| 1 | Write a **Zod schema** for your namespace using the exported primitives | `your-module/your-module.config.ts` |
| 2 | Export the **inferred type** (`XxxConfig`) next to the schema — Config only exports `AppConfig`; every module owns its own type | same file |
| 3 | Decide which fields are **secret** and list them in `secretPaths` | at registration |
| 4 | **Register** with `ConfigModule.forFeature(...)` in your module's `imports` | `your-module.module.ts` |
| 5 | **Inject** `CONFIG_SERVICE`, read with `getNamespace<XxxConfig>('…')` | your providers |
| 6 | Add rules that depend on other namespaces (usually `app.env`) via `registerCrossValidation` | [§9.5](#95-rules-that-depend-on-another-namespace) |
| 7 | Add every variable to **`.env.example`** and to the Config spec's **catalog** (the catalog is the contract; a key that isn't in it has no owner and no drift protection) | docs |
| 8 | **Test** your module against `staticSource` | [§9.8](#98-testing-your-module) |

### 9.2 Worked example — an infrastructure module (Redis)

**Step 1–2: schema + type**

```ts
// redis/redis.config.ts
import { z } from 'zod';
import { booleanSchema, numberSchema, portSchema, secretValueSchema } from '../config';

export const redisConfigSchema = z.object({
  host: z.string().min(1),                             // required
  port: portSchema.default(6379),
  password: secretValueSchema.optional(),              // secret — declared at registration (step 3)
  keyPrefix: z.string().min(1),                        // REQUIRED, no default: a shared prefix is a real production risk
  maxRetriesPerRequest: numberSchema.default(3),
  commandTimeoutMs: numberSchema.default(2000),
  tls: z.object({ enabled: booleanSchema.default(false) }).prefault({}),
});

export type RedisConfig = z.infer<typeof redisConfigSchema>;
```

**Step 3–4: register**

```ts
// redis/redis.module.ts
import { Module } from '@nestjs/common';
import { ConfigModule } from '../config';
import { redisConfigSchema } from './redis.config';
import { redisClientProvider } from './general-client.provider';
import { REDIS_CLIENT } from './redis.tokens';

@Module({
  imports: [
    ConfigModule.forFeature('redis', redisConfigSchema, {
      description: 'Cache-purpose Redis connection',
      secretPaths: ['password'],                       // ← do NOT forget this (§6.1)
    }),
  ],
  providers: [redisClientProvider],
  exports: [REDIS_CLIENT],
})
export class RedisModule {}
```

`ConfigModule` is global, so you do **not** import `forRoot` here — only `forFeature`. `forFeature` requires `ConfigModule.forRoot()` to exist somewhere in the application's module graph.

**Step 5: read**

```ts
// redis/general-client.provider.ts
import { Provider } from '@nestjs/common';
import { CONFIG_SERVICE, type ConfigService } from '../config';
import type { RedisConfig } from './redis.config';
import { REDIS_CLIENT } from './redis.tokens';

export const redisClientProvider: Provider = {
  provide: REDIS_CLIENT,
  inject: [CONFIG_SERVICE],
  useFactory: async (config: ConfigService) => {
    const cfg = config.getNamespace<RedisConfig>('redis');   // typed, validated, frozen
    return connect({
      host: cfg.host,
      port: cfg.port,
      password: cfg.password,
      keyPrefix: cfg.keyPrefix,
      maxRetriesPerRequest: cfg.maxRetriesPerRequest,
      commandTimeout: cfg.commandTimeoutMs,
      tls: cfg.tls.enabled ? {} : undefined,
    });
  },
};
```

By the time any provider that injects `CONFIG_SERVICE` runs, the whole pipeline has already succeeded — **you never need to check "is config ready?"** and a missing value can't reach you.

**Step 7: environment & documentation**

```bash
# .env.example
REDIS__HOST=localhost
REDIS__PORT=6379
REDIS__KEY_PREFIX=myapp-dev        # required — set explicitly in EVERY environment
REDIS__MAX_RETRIES_PER_REQUEST=3
REDIS__COMMAND_TIMEOUT_MS=2000
REDIS__TLS__ENABLED=false
# REDIS__PASSWORD — env-injected only in staging/production (never commit it)
```

Check each name against the algorithm in [§4.1](#41-environment-variable-naming): `commandTimeoutMs` → `REDIS__COMMAND_TIMEOUT_MS`.

### 9.3 Worked example — a domain module

Domain modules use exactly the same mechanism. The difference is *what belongs in config*:

| Belongs in Config | Belongs in code |
|---|---|
| Values that differ **per environment/deployment**: URLs, credentials, timeouts, key prefixes, feature on/off switches that ops flip | Business rules and constants: pricing logic, status machines, validation rules about the *domain itself* |

```ts
// consultations/consultations.config.ts
export const consultationsConfigSchema = z.object({
  videoProvider: z.object({
    baseUrl: z.url(),
    apiKey: secretValueSchema,                    // secret
    requestTimeoutMs: numberSchema.default(5000),
  }),
  reminderLeadTime: durationSchema.default('15m'), // → 900 (seconds!)
});
export type ConsultationsConfig = z.infer<typeof consultationsConfigSchema>;

// consultations/consultations.module.ts
ConfigModule.forFeature('consultations', consultationsConfigSchema, {
  secretPaths: ['videoProvider.apiKey'],
});
```

```ts
@Injectable()
export class ReminderScheduler {
  private readonly leadSeconds: number;
  constructor(@Inject(CONFIG_SERVICE) config: ConfigService) {
    this.leadSeconds = config.getNamespace<ConsultationsConfig>('consultations').reminderLeadTime; // seconds
  }
}
```

> **Reminder:** `durationSchema` outputs **seconds**. A `.default('15m')` goes in as a *string* (the schema parses it) and comes out as `900`.

Config values are *data*. A domain module must never branch on a config value *inside Config*, and Config never decides what a value means — the consuming module does.

### 9.4 Reading values — patterns and rules

```ts
// ✅ Preferred: the whole namespace, typed from your own schema
const cfg = config.getNamespace<RedisConfig>('redis');

// ✅ A single value you genuinely need (type is YOUR assertion — prefer the line above)
const port = config.get<number>('redis.port');

// ✅ A registered-but-optional value with a fallback
const password = config.get<string | undefined>('redis.password', undefined);

// ✅ Branch without throwing
if (config.has('redis.password')) { /* … */ }
```

| Rule | Why |
|---|---|
| Read in the **constructor / factory**, keep it in a `readonly` field — **unless** the path is hot-reloadable ([§7.4](#74-the-consumer-contract-read-fresh-or-subscribe)) | Everything else is immutable for the process lifetime; reads are cheap in-memory lookups but there's no reason to repeat them |
| Prefer `getNamespace()` | One typed object derived from your schema, instead of N untyped string paths |
| **Don't** write `config.get('x') ?? fallback` | Single-argument `get` throws; it never returns `undefined` |
| **Don't** catch `ConfigMissingError` to "fall back" | It means a schema/typo bug. Put the default in the **schema**, where it is visible in one place |
| **Don't** mutate what you read | It is deep-frozen; clone if you need a modified copy |
| **Don't** read `process.env` yourself | Config is the only module allowed to (Tracing's `OTEL_*` bootstrap is the single documented exception, because it must run before Config exists) |

### 9.5 Rules that depend on another namespace

If a rule needs `app.env` or another module's settings, it cannot live in your schema. Register a **cross-validation** function. It must be registered **synchronously, before the registry is sealed** ([§3.4](#34-the-registration-barrier-important-for-module-authors)), from a provider that injects **only `CONFIG_REGISTRY`**:

```ts
// redis/redis.tokens.ts
export const REDIS_CONFIG_RULES = Symbol('REDIS_CONFIG_RULES');   // all tokens live in *.tokens.ts

// redis/redis.module.ts
import { CONFIG_REGISTRY, ConfigValidationError, type ConfigRegistry, type AppConfig } from '../config';

const redisConfigRules: Provider = {
  provide: REDIS_CONFIG_RULES,
  inject: [CONFIG_REGISTRY],                   // ← ONLY the registry. Never CONFIG_SERVICE here.
  useFactory: (registry: ConfigRegistry) => {  // ← synchronous: no await before registering
    registry.registerCrossValidation((ctx) => {
      const env = (ctx.config['app'] as AppConfig).env;
      if (env === 'production' && ctx.wasSupplied('redis.db')) {
        throw new ConfigValidationError(
          'redis',
          'REDIS__DB is dev-only and must not be set when NODE_ENV=production',   // names the variable, not its value
        );
      }
    });
    return true;
  },
};
// add `redisConfigRules` to the module's `providers`
```

Why not `CONFIG_SERVICE`? It resolves only **after** the pipeline finishes — a provider depending on it would register too late (and the registry would already be sealed).

### 9.6 Hot-reloadable settings

You cannot make an arbitrary setting hot-reloadable. Only the whitelist (`logging.level`, `rateLimit.*`) is, and growing it is a **coordinated spec change** (it must first be shown to have no cross-namespace dependency, because hot-reload re-validates only the owning namespace).

If you *consume* a whitelisted path (Logger, Resilience), follow [§7.4](#74-the-consumer-contract-read-fresh-or-subscribe): read fresh on every use, or subscribe with `onChange` and update your own state. Never cache it at construction.

### 9.7 Wiring `onNotice` to the Logger *(for the Logger/bootstrap author)*

Config boots **before** Logger and cannot depend on it, so `onNotice` is a plain callback. Boot-time warnings (unknown variable, default used in production) *must* go to `stderr` — Logger doesn't exist yet. Later notices (hot-reload rejections, listener errors) can go through Logger. A late-bound sink handles both:

```ts
// app.module.ts
export const configNoticeSink: { forward?: (n: ConfigNotice) => void } = {};

ConfigModule.forRoot({
  onNotice: (n) =>
    configNoticeSink.forward
      ? configNoticeSink.forward(n)
      : process.stderr.write(`${JSON.stringify({ module: 'config', ...n })}\n`),   // same shape as Config's own fallback
});

// logger side, once the logger exists (e.g. in an OnModuleInit hook):
const log = logger.child({ module: 'Config' });
configNoticeSink.forward = (n) =>
  n.level === 'error' ? log.error(`[config] ${n.code}: ${n.message}`)
                      : log.warn(`[config] ${n.code}: ${n.message}`);
```

If `onNotice` is omitted entirely, Config writes `{"module":"config","level":…,"code":…,"message":…}` lines to `process.stderr` itself. A sink that **throws** never breaks configuration — Config falls back to `stderr` and emits `notice-sink-failed`.

### 9.8 Testing your module

**Rule: never use real `.env` files or `process.env` in tests.** Use `staticSource` with `exitOnValidationFailure: false`.

Because the built-in `app` namespace is always registered, **every** test config must supply its three required values:

```ts
// test/config.fixtures.ts
export const BASE_ENV = {
  NODE_ENV: 'test',
  APP__NAME: 'test-app',
  APP__FRONTEND_URL: 'http://localhost:5173',
};
```

**Happy path**

```ts
import { Test } from '@nestjs/testing';
import { ConfigModule, CONFIG_SERVICE, staticSource, type ConfigService } from '../config';

const moduleRef = await Test.createTestingModule({
  imports: [
    ConfigModule.forRoot({
      sources: [staticSource({ ...BASE_ENV, REDIS__HOST: 'localhost', REDIS__KEY_PREFIX: 'test' })],
      exitOnValidationFailure: false,       // throw instead of process.exit(1)
      onNotice: () => {},                    // keep test output clean (or collect notices and assert on them)
    }),
    RedisModule,
  ],
}).compile();

const cfg = moduleRef.get<ConfigService>(CONFIG_SERVICE).getNamespace<RedisConfig>('redis');
expect(cfg.port).toBe(6379);                // schema default applied
```

`staticSource` values may be objects — they are `JSON.stringify`-ed — which makes JSON-blob variables easy: `TOKENS__PROFILES: [{ name: 'default', … }]`.

**Failure path** — assert your schema really rejects what it should:

```ts
await expect(
  Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ sources: [staticSource({ ...BASE_ENV, REDIS__HOST: 'localhost' })], exitOnValidationFailure: false }),
      RedisModule,
    ],
  }).compile(),
).rejects.toBeInstanceOf(ConfigValidationError);   // .errors contains: "REDIS__KEY_PREFIX: required (env var not set)"
```

**What every module's test suite should cover**

- Valid input passes; each invalid variant fails with the expected *variable-named* message.
- Defaults are applied; required fields with no default fail when missing.
- **`secretPaths` ↔ catalog contract, in both directions** (every `secret: yes` field is declared; nothing declared is unmarked).
- Cross-namespace rules (if any): passes in `development`, fails in `production` with the right message.
- A secret never appears in a validation error message ([§5.5](#55-how-errors-are-reported)).

**Testing hot-reload consumption** (Logger, Resilience, …) — assert the *effect*, not that your callback fired. `ConfigSource` is exported, so you can drive a watchable source yourself:

```ts
function watchableSource(initial: Record<string, string>) {
  const wrap = (r: Record<string, string>) =>
    Object.fromEntries(Object.entries(r).map(([k, value]) => [k, { value, origin: 'test-override' as const }]));
  let push: (u: Record<string, RawValueWithProvenance>) => void = () => {};
  const source: ConfigSource = {
    name: 'test-watch', critical: true,
    load: async () => wrap(initial),
    watch: (cb) => { push = cb; return () => {}; },
    health: async () => ({ healthy: true, critical: true }),
  };
  return { source, emit: (u: Record<string, string>) => push(wrap(u)) };
}

// Boot with hotReload: { enabled: true } (the full whitelist), then:
emit({ LOGGING__LEVEL: 'debug' });
// …assert the logger now actually emits at debug — not merely that onChange was called.
```

(Your own `logging` / `rateLimit` namespace must be registered for the update to be accepted — [§7.3](#73-what-happens-on-an-update).)

### 9.9 For the Health & Metrics module authors

Config never pushes. Both are **synchronous pull** methods you call on your own cadence:

```ts
const health  = config.getHealth();            // → ConfigHealth
const metrics = config.getMetricsSnapshot();   // → { counters, histograms, gauges } as plain numbers
```

Relabel the result into your own system. Config never holds a Health or Metrics client. Shapes and metric names are in [§11](#11-observability).

### 9.10 Do's and Don'ts

| ❌ Don't | ✅ Do |
|---|---|
| `process.env.DATABASE_URL` anywhere outside Config | `config.getNamespace<DatabaseConfig>('database')` |
| `config.get('x') ?? 'fallback'` | Put the default in your schema |
| Use `secretValueSchema` without `secretPaths` | Always declare both; test both directions |
| `z.coerce.boolean()` for a flag | `booleanSchema` (`"false"` really is `false`) |
| Give an environment-named default (`keyPrefix: 'prod'`) | Make it required with no default |
| Treat `durationSchema` as milliseconds | It is **seconds**; name and convert deliberately |
| Cache a hot-reloadable namespace in a field | Read fresh per use, or `onChange` |
| Register a schema lazily / after boot | `forFeature()` in your module's `imports` |
| Inject `CONFIG_SERVICE` in a provider that registers rules | Inject only `CONFIG_REGISTRY` there |
| Interpolate a config value into an error message | Name the variable, never the value |
| Log a whole namespace containing secrets | Log only the fields you need, never secrets |
| Import `config/pipeline/*`, `config/sources/*`, internal tokens | Import only from `config/index.ts` |
| Put business rules or per-tenant data in Config | Keep them in the domain; Config holds per-environment *data* |
| Add a `hotReload.paths` entry or whitelist item "so ops can flip it live" | Hot-reload is a coordinated spec change; the default is immutable |

---
## 10. Extending the Config Module

These are changes to the Config module **itself** (a pull request against `config/`), not something an application does at runtime.

### 10.1 Adding a source (e.g. a remote source)

1. Implement `ConfigSource` ([§4](#4-configuration-sources)) in `sources/`.
   - Set `critical` deliberately: `false` if the source only carries hot-reload values that have safe fallbacks (a remote source), `true` if it is the sole carrier of required values.
   - Return raw values **untransformed**, in the source's own key format (`keyFormat: 'env'` or `'dotted'`).
   - Tag every value with the correct `origin`. If you need a new origin, add it to `ConfigValueOrigin` **and** give it a rank in `ORIGIN_RANK` (`pipeline/config.loader.ts`) **and** decide how the production guard treats it (`pipeline/config.guards.ts`) — the three must change together, or precedence/guard behavior silently diverges.
   - Implement `watch()` only if the source can push changes; gate it with `watchEnvironments`. A source implementing `watch()` outside `development`/`test` is what finally makes hot-reload effective in staging/production.
   - `health()` must reflect both the last `load()` **and**, if `watch()` is active, the live watch connection.
2. Add it to the `defaultSources()` list in `config.module.ts`. (Passing `sources` to `forRoot` *replaces* the list; and the concrete sources are not part of the public surface, so applications cannot compose "defaults + mine" from outside.)
3. Follow the one-adapter-at-a-time rule: build a source when a real need exists, not speculatively.

### 10.2 Adding a `SecretResolver`

Implement `SecretResolver` (`prefix`, `resolve()`, `health()`), pick **one** secret manager, and pass it via `forRoot({ secretResolver })`. The pipeline wiring (provenance guard, `secretPaths`-only candidates, timeout, aggregated errors, `secretRefs` reporting) already exists — see [§6.5](#65-secret-references--the-secretresolver-deferred). Note that `health()` is part of the contract but is not currently polled by Config. If your scheme is not `vault` or `aws-secrets`, the resolver's `prefix` is what makes it a recognized reference.

### 10.3 Adding to the hot-reload whitelist

Edit `hot-reload/hot-reload.whitelist.ts` **and** the spec (§10.1) together. Before adding an entry, confirm it takes part in **no cross-namespace validation rule** — hot-reload re-validates only the owning namespace and skips step 4c. Never add a secret path or an array-element path.

### 10.4 Adding a primitive schema

Add it to `schema/primitives.ts` and export it from `index.ts`. A primitive must be reusable across modules and must not encode a business meaning. Remember env vars are always strings: anything numeric/boolean needs an explicit conversion step (`z.coerce.boolean()` is never acceptable).

---

## 11. Observability

Config exposes health and metrics as plain **synchronous pull** methods — no push, no Health/Metrics client, no dependency in either direction ([§9.9](#99-for-the-health--metrics-module-authors)).

### 11.1 Health — `getHealth()`

```ts
interface ConfigHealth {
  loaded: boolean;
  sources: Array<{
    name: string; healthy: boolean; critical: boolean;
    lastLoadAt?: string; latencyMs?: number; error?: string;
  }>;
  schemaValid: boolean;
  hotReloadActive: boolean;
  configVersion?: number;
}
```

```jsonc
{
  "loaded": true,
  "sources": [
    { "name": "dotenv",      "healthy": true, "critical": true, "lastLoadAt": "2026-10-04T07:12:03.120Z", "latencyMs": 4 },
    { "name": "environment", "healthy": true, "critical": true, "lastLoadAt": "2026-10-04T07:12:03.118Z", "latencyMs": 1 }
  ],
  "schemaValid": true,
  "hotReloadActive": false
}
```

- A **critical** source being down means the application never booted, so a running instance reports healthy sources.
- An **optional** source being down shows `healthy: false` with `error`, while boot continues (degraded).
- `hotReloadActive` reflects **reality, not intent**: `true` only if a watch-capable source is actually connected. It is `false` in staging/production today — the honest signal that hot-reload is inert there.
- Because `ConfigSource.health()` is async but `getHealth()` is synchronous, each call returns the **last-known** state and kicks off a background refresh of the sources' live health.
- Health **never** contains configuration values.

### 11.2 Metrics — `getMetricsSnapshot()`

```ts
{ counters: ConfigMetricSample[]; histograms: ConfigHistogramSample[]; gauges: ConfigMetricSample[] }
// sample = { name, labels, value }   histogram = { name, labels, count, sum /* seconds */ }
```

| Name | Type | Labels |
|---|---|---|
| `config_loads_total` | counter | `source`, `status` |
| `config_load_failures_total` | counter | `source`, `reason` |
| `config_secret_resolutions_total` | counter | `provider`, `status` |
| `config_hot_reloads_total` | counter | `path` |
| `config_load_duration_seconds` | histogram | `source` |
| `config_secret_resolution_duration_seconds` | histogram | `provider` |
| `config_sources_healthy` | gauge | `source` |
| `config_namespaces_registered` | gauge | — |
| `config_version` | gauge | — |

**No configuration value ever appears in a label.**

### 11.3 Notices

Every warning and non-fatal event goes through the single `onNotice` channel (or `stderr` as JSON by default):

| Code | Level | Meaning |
|---|---|---|
| `unknown-var` | warning | A variable that looks like config (`MODULE__KEY` in the process env, or any key in a `.env*` file) matches no registered path. Usually a typo; includes `did you mean …?` when a close match exists. |
| `default-in-production` | warning | N values fell back to schema defaults in production — review that none should be explicit. |
| `optional-source-unavailable` | warning | An optional source failed to load; boot continues degraded. |
| `ignored-app-env` | warning | `APP__ENV` was set and ignored — the environment comes only from `NODE_ENV`. |
| `hot-reload-source-failed` | warning | A source's `watch()` could not start. |
| `hot-reload-ignored` | warning | A watched change hit a non-whitelisted path — restart required. |
| `hot-reload-rejected` | error | A hot-reload update failed validation or touched a secret path; **previous values stay active**. |
| `hot-reload-listener-error` | error | An `onChange` listener threw. The swap already happened and other listeners still ran. |
| `hot-reload-failed` | error | Unexpected failure inside the hot-reload handler. |
| `notice-sink-failed` | error | Your `onNotice` callback threw; Config fell back to `stderr`. |

The `unknown-var` warning is deliberately scoped so it stays a signal: only variables present in a loaded `.env*` file, or `MODULE__KEY`-shaped (contain `__`) variables in `process.env`, or `NODE_ENV` — never `PATH`, `HOME`, `npm_*` and friends. Variables listed in `legacyEnvVars` are exempt.

---

## 12. Troubleshooting

### Startup failures

| Symptom | Likely cause | Fix |
|---|---|---|
| `NODE_ENV: required (env var not set)` / app won't start in any environment | `NODE_ENV` not set (no silent default exists) | Set `NODE_ENV` to `development`, `staging`, `production` or `test` |
| `NODE_ENV` rejected with `dev` | Only the four literal values are accepted | Use `development` |
| `APP__NAME`, `APP__FRONTEND_URL: required` in a **unit test** | The built-in `app` namespace is always registered | Add [`BASE_ENV`](#98-testing-your-module) to every test's `staticSource` |
| `X: required (env var not set)` | A schema field with no default and no source value | Set the variable; or, if it should have a safe default, put it in the schema |
| `X: expected number, received string "abc" (env vars are always strings — check for stray quotes)` | Wrong type | Fix the value; check for quotes/whitespace |
| `…: a literal secret was read from a committed file (dotenv) — in production secrets must be injected via process.env…` | A secret literal in `.env` / `.env.production` / `*.local` in staging/production | Inject it through the orchestrator's environment, or use a `vault://` / `aws-secrets://` reference |
| `…: secret reference "vault://…" but no SecretResolver for "vault" is registered` | A reference was used but no `SecretResolver` is configured (blocked in **every** environment) | Register a resolver, or inject the literal via `process.env` until one ships |
| `…: deliver multiline secrets via <NAME>_FILE only` | A PEM/multiline secret supplied inline | Use `NAME_FILE=/path/to/file` ([§4.4](#44-multiline-secrets--the-_file-convention)) |
| `.env line N (KEY): unquoted value contains "#" — dotenv would silently drop everything from the "#" on…` | An unquoted value contains `#` | Wrap the value in quotes, or put the comment on its own line ([§4.3](#43-dotenvconfigsource--env-files)) |
| `registerSchema('x') was called after configuration loading started…` (`ConfigRegistrationError`) | Registration after Load, e.g. from a provider that awaited I/O first, or injected `CONFIG_SERVICE` | Use `forFeature()`; for rules, inject only `CONFIG_REGISTRY` and register synchronously ([§3.4](#34-the-registration-barrier-important-for-module-authors)) |
| `Namespace "x" is already registered. Duplicate registration is an error…` | Two modules register the same namespace | One owner per namespace; a different shape is a different namespace |
| Nest: *"provider not found: CONFIG_REGISTRY"* from `forFeature` | `ConfigModule.forRoot()` is not in the module graph | Import `forRoot` once in `AppModule` |

### Runtime surprises

| Symptom | Likely cause | Fix |
|---|---|---|
| `ConfigMissingError` (`unregistered`) from `get()` | Typo in the path, or the owning module never called `forFeature` | Fix the path; use `getNamespace()`; make sure the module is imported |
| `ConfigMissingError` (`absent`) from `get()` | Registered optional field with no value | Use `get(path, default)` or `has(path)` |
| `get('x', fallback)` still throws | A default does not excuse an **unregistered** path | Fix the path |
| A setting seems ignored; no error | The variable name doesn't map to your schema key (e.g. `REDIS__PUBSUB_DB` vs `pubSubDb`) | Look for the `unused var … did you mean …?` notice; match the [§4.1](#41-environment-variable-naming) algorithm |
| `durationSchema` value is "1000× too small" | It returns **seconds**, you used it as milliseconds | Convert, or use `numberSchema` with a `Ms` key |
| `z.coerce.boolean()` flag is always `true` | `Boolean("false")` is `true` | Use `booleanSchema` |
| `logging.level` change has no effect in staging/production | Hot-reload is inert there (`hotReloadActive: false`) | Restart, or ship a watch-capable source |
| Hot-reload change has no effect in dev | `hotReload` not enabled, namespace not registered, or consumer cached the value | Enable `hotReload`, register `logging`/`rateLimit`, follow [§7.4](#74-the-consumer-contract-read-fresh-or-subscribe) |
| `ConfigRegistrationError` when calling `onChange` | Path/namespace isn't whitelisted | Only `logging.level` and `rateLimit.*` are hot-reloadable |
| Your `T` in `get<T>()` is wrong at runtime | `get<T>` is an unchecked assertion | Use `getNamespace<T>()` with a `z.infer` type |
| A secret appears in a log line | You logged the namespace object | Log only non-secret fields; Config can't protect values after you read them |

---

## 13. Implementation Notes & Deviations From the Spec

Where the code is deliberately stricter than, or adds to, the written spec — useful to know when reading the spec side by side with the code:

| Topic | Behavior in the code |
|---|---|
| **Unquoted `#` in `.env`** | Rejected outright (the spec only said inline comments are unsupported). `dotenv` would otherwise silently truncate secrets/URLs. Verified against the pinned `dotenv` version; bumping it requires re-verifying. |
| **Registration barrier & seal** | The spec says Nest ordering "handles this naturally". The code makes it explicit: one macrotask after Load, then the registry is sealed and late registration throws. |
| **`.local` files rank** | `.env*.local` (`local-file`) ranks **below** `process.env` and **above** committed files. The production guard treats `local-file` exactly like `committed-file`. |
| **`hotReload.sources`** | Typed as an optional name filter (`'dotenv' \| 'remote'`) matched against `ConfigSource.name`; the dotenv watch is the real MVP source. `pollIntervalMs` is accepted but unused (reserved). |
| **Primitives** | `numberSchema` and `booleanSchema` exist beyond the spec's list, because env vars are always strings. |
| **`csvArray`** | `""` yields `[]` (explicit empty list). Empty *items* (`a,,b`) are only rejected if the item schema rejects them. |
| **Multiline-secret check** | Applies in **all** environments, not only strict ones. |
| **Secret scrub** | Ignores values under 4 characters. |
| **Hot-reload updates** | Only the changed leaves are applied onto the previous namespace value; unchanged and resolved-secret fields are not re-derived. Removed keys do not unset at runtime. |
| **`staticSource`** | Skips `undefined`/`null`; objects/arrays are `JSON.stringify`-ed. |
| **Secret resolver timeout** | Fixed at 10 s; not currently configurable from `forRoot`. |
| **`isProduction()`** | `true` only for `production`; `staging` is *strict* for the secret guard but not "production". |
| **Concrete sources** | Not exported; only `staticSource` is. Passing `sources` to `forRoot` replaces the default list. |

---

## 14. Requirements & Dependencies

| Dependency | Notes |
|---|---|
| **Node.js** | A version with global `performance` and stable `fs.watch` (current LTS) |
| **`@nestjs/common`** | Dynamic modules, DI, lifecycle hooks |
| **`zod` v4** | Uses `ZodType`, `.pipe()`, `.prefault()`, `z.NEVER`, `safeParse(…, { reportInput: true })` and the `_zod.def` introspection in `schema-paths.ts` |
| **`dotenv` 17.x** | Only `dotenv.parse()` is used — **never** `dotenv.config()` |
| *dev:* `@nestjs/testing`, `vitest` | For module and integration tests |

**Boundary rule.** `src/infrastructure/config/**` is importable from outside **only through `config/index.ts`** (enforced by an ESLint boundary rule). Everything else — loader, validator, guards, sources, store, internal tokens — is private.

**Related specifications:** *Config Infrastructure Module — Specification v9* (this module's contract), *Tracing spec §2.1/§6* (the one documented `process.env` exception: `OTEL_*`), *Logger spec §5, §12* (consumes `logging.level`, `app.*`), *Resilience spec §15* (consumes `rateLimit.*`), *Architecture v3 §0 principles 5, 22*.
