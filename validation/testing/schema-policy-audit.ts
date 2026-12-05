/**
 * Schema policy audit — finds public-input schemas that let ONE request make the server do unbounded work.
 *
 * Architecture principle 18: every unbounded or potentially unbounded runtime collection MUST have an explicit capacity
 * and a defined overflow behaviour. A request body is exactly that — and Zod parses all of an array before it says no
 * (its `.max()` is a CHECK that runs after the elements were parsed). The HTTP body-size limit is the outer wall; this
 * audit is how a schema earns the right to sit behind it. `boundedArray()` runs a cheap `z.array(z.unknown()).max(n)`
 * first, so an over-long array never reaches the element schema (re-measured on Zod 4 in `primitives.spec.ts`).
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
 *  - `passthrough-object`   `z.looseObject()` / `.passthrough()` / `.catchall()` — unknown keys are kept (mass assignment)
 *  - `unbounded-any`        `z.any()` / `z.unknown()` / `z.custom()` — accepts anything, parses nothing
 *  - `recursive-schema`     `z.lazy()` or a self-referencing getter — a deeply nested input can overflow the stack (a
 *                           RangeError, not a ZodError: a 500)
 *  - `unrecognized-schema`  a node this audit does not know how to read — a Zod 3 schema, a `zod/mini` node of a future
 *                           type, a value that is not a schema at all. FAIL CLOSED: the audit never calls what it cannot
 *                           read "fine" (review H5/M-2 — a Zod 4 schema used to pass with zero findings).
 *
 * It does NOT report numbers (a number is O(1)) and it never rewrites a schema. Anything the domain decides to accept on
 * purpose goes through `allow`, and every allowance REQUIRES a written reason — an exception nobody can explain is a bug.
 *
 * Zod 4 internals (`schema._zod.def.type`, the check names in `def.checks`) are read structurally, by name, and pinned by
 * `schema-policy-audit.spec.ts` against the real installed Zod, exactly as `route-input-audit.ts` pins Nest's metadata keys.
 * A Zod upgrade that renames one of them turns that pin test red — and, because unknown nodes are reported, never silent.
 */
import type { INestApplicationContext } from '@nestjs/common';
import type { ZodDto } from '../dto/create-zod-dto.js';
import { isBoundedByConstruction } from '../schemas/primitives.js';
import { collectRouteParams } from './route-input-audit.js';

export type SchemaPolicyRule =
  | 'unbounded-array'
  | 'unbounded-string'
  | 'unbounded-record'
  | 'unbounded-collection'
  | 'passthrough-object'
  | 'unbounded-any'
  | 'recursive-schema'
  | 'unrecognized-schema';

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
  'unbounded-array':
    'use boundedArray(item, max) — a bare .max() still parses every element',
  'unbounded-string':
    'add .max(n), or use text({ max }) / a fixed-width format such as z.uuid()',
  'unbounded-record':
    'a record has no key limit — bound it another way or allow it with a reason',
  'unbounded-collection':
    'a Map has no size limit; give a Set .max(n) — or allow it with a reason',
  'passthrough-object':
    'unknown keys are kept — use z.object() / z.strictObject(), not z.looseObject() / .passthrough() / .catchall()',
  'unbounded-any':
    'z.any() / z.unknown() / z.custom() accepts anything — give it a shape',
  'recursive-schema':
    'a deeply nested input can overflow the stack (a 500) — avoid a recursive schema on a public input or allow it with a reason',
  'unrecognized-schema':
    'the audit cannot read this schema (Zod 3? a new Zod node type?) — fix the schema or allow it with a reason',
};

/**
 * String FORMATS whose own pattern fixes (or tightly caps) the length. Deliberately NOT here: `email`, `url`, `jwt`, `base64`,
 * `cuid`, `cuid2`, `emoji`, `datetime`, `time`, `duration` — their patterns accept any length, so they need a `.max()`.
 */
const BOUNDED_STRING_FORMATS = new Set([
  'uuid',
  'guid',
  'ulid',
  'nanoid',
  'xid',
  'ksuid',
  'ipv4',
  'ipv6',
  'cidrv4',
  'cidrv6',
  'mac',
  'e164',
  'date',
]);
/** String CHECKS that cap the length: `.max(n)` and `.length(n)`. */
const BOUNDING_STRING_CHECKS = new Set(['max_length', 'length_equals']);

/** Node types that are O(1) to parse and accept no caller-sized structure. */
const SCALAR_TYPES = new Set([
  'number',
  'boolean',
  'bigint',
  'date',
  'symbol',
  'undefined',
  'null',
  'void',
  'never',
  'nan',
  'literal',
  'enum',
]);
/** Single-child wrappers: the policy of the wrapped schema is the policy of the wrapper. */
const WRAPPER_TYPES = new Set([
  'optional',
  'nullable',
  'default',
  'prefault',
  'catch',
  'readonly',
  'nonoptional',
  'success',
]);

/** Deeper than any real DTO — a schema nested further than this is reported instead of walked. */
const MAX_DEPTH = 64;

interface ZodNodeDef {
  readonly type?: unknown;
  readonly [key: string]: unknown;
}

/** The Zod 4 definition of a node (`schema._zod.def`), or `undefined` when the value is not a Zod 4 schema. */
function defOf(schema: unknown): ZodNodeDef | undefined {
  if (typeof schema !== 'object' || schema === null) return undefined;
  const def = (schema as { _zod?: { def?: unknown } })._zod?.def;
  return typeof def === 'object' &&
    def !== null &&
    typeof (def as ZodNodeDef).type === 'string'
    ? (def as ZodNodeDef)
    : undefined;
}

const typeOf = (schema: unknown): string | undefined => {
  const t = defOf(schema)?.type;
  return typeof t === 'string' ? t : undefined;
};

/** `def.checks` as `{ check, format }` records — each check is itself a node with `_zod.def`. */
function checksOf(
  def: ZodNodeDef,
): Array<{ check: string | undefined; format: string | undefined }> {
  const checks = Array.isArray(def.checks) ? (def.checks as unknown[]) : [];
  return checks.map((c) => {
    const cd = (
      c as { _zod?: { def?: { check?: unknown; format?: unknown } } } | null
    )?._zod?.def;
    return {
      check: typeof cd?.check === 'string' ? cd.check : undefined,
      format: typeof cd?.format === 'string' ? cd.format : undefined,
    };
  });
}

const hasCheck = (def: ZodNodeDef, name: string): boolean =>
  checksOf(def).some((c) => c.check === name);

/** `z.pipe(z.array(z.unknown()).max(n), z.array(item))` — the shape `boundedArray()` builds, recognised structurally. */
function boundedArrayElement(
  def: ZodNodeDef,
): { element: unknown } | undefined {
  const input = defOf(def.in);
  const output = defOf(def.out);
  if (input?.type !== 'array' || output?.type !== 'array') return undefined;
  if (typeOf(input.element) !== 'unknown' || !hasCheck(input, 'max_length'))
    return undefined;
  return { element: output.element };
}

function isBoundedString(node: unknown, def: ZodNodeDef): boolean {
  if (isBoundedByConstruction(node)) return true;
  if (typeof def.format === 'string' && BOUNDED_STRING_FORMATS.has(def.format))
    return true; // z.uuid(), z.iso.date(), …
  return checksOf(def).some(
    (c) =>
      (c.check !== undefined && BOUNDING_STRING_CHECKS.has(c.check)) ||
      (c.check === 'string_format' &&
        c.format !== undefined &&
        BOUNDED_STRING_FORMATS.has(c.format)), // z.string().uuid()
  );
}

const join = (path: string, segment: string): string =>
  path === '' ? segment : `${path}.${segment}`;

/** Every policy violation inside ONE schema. Pure; total on any VALUE (a non-schema is `unrecognized-schema`); terminates on any schema graph (cycles are reported). */
export function inspectSchemaBounds(schema: unknown): SchemaBoundsFinding[] {
  const found = new Map<string, SchemaBoundsFinding>();
  const active = new Set<object>(); // schemas on the CURRENT descent only: a shared schema is reported at every path that uses it
  const report = (path: string, rule: SchemaPolicyRule): void => {
    found.set(`${path}\u0000${rule}`, {
      path: path === '' ? '(root)' : path,
      rule,
    });
  };

  // `visit` owns the cycle bookkeeping; `descend` owns the per-type rules (so its early `return`s can never skip the cleanup).
  const descend = (
    node: unknown,
    def: ZodNodeDef,
    path: string,
    depth: number,
  ): void => {
    const type = def.type as string;
    if (SCALAR_TYPES.has(type) || type === 'transform') return; // numbers, booleans, enums, literals, dates… are O(1)
    if (WRAPPER_TYPES.has(type)) return visit(def.innerType, path, depth + 1);

    switch (type) {
      case 'object': {
        const catchall = def.catchall;
        if (catchall !== undefined && catchall !== null) {
          const catchallType = typeOf(catchall);
          if (catchallType !== 'never') report(path, 'passthrough-object');
          // `.passthrough()` / `z.looseObject()` are `catchall: z.unknown()` — one finding, not a second "unbounded-any".
          if (catchallType !== 'never' && catchallType !== 'unknown')
            visit(catchall, join(path, '*'), depth + 1);
        }
        const shape = def.shape as Record<string, unknown> | undefined;
        for (const [key, child] of Object.entries(shape ?? {}))
          visit(child, join(path, key), depth + 1);
        return;
      }
      case 'array':
        report(path, 'unbounded-array');
        visit(def.element, `${path}[]`, depth + 1);
        return;
      case 'pipe': {
        const bounded = boundedArrayElement(def);
        if (bounded !== undefined)
          visit(bounded.element, `${path}[]`, depth + 1); // a bounded array: only its elements remain
        else {
          visit(def.in, path, depth + 1);
          visit(def.out, path, depth + 1);
        }
        return;
      }
      case 'string':
        if (!isBoundedString(node, def)) report(path, 'unbounded-string');
        return;
      case 'record':
        report(path, 'unbounded-record');
        visit(def.valueType, `${path}{}`, depth + 1);
        return;
      case 'map':
        report(path, 'unbounded-collection');
        visit(def.valueType, `${path}{}`, depth + 1);
        return;
      case 'set':
        if (!hasCheck(def, 'max_size')) report(path, 'unbounded-collection');
        visit(def.valueType, `${path}[]`, depth + 1);
        return;
      case 'any':
      case 'unknown':
      case 'custom':
        report(path, 'unbounded-any');
        return;
      case 'lazy':
        report(path, 'recursive-schema'); // not descended into: it may never end
        return;
      case 'tuple':
        (Array.isArray(def.items) ? (def.items as unknown[]) : []).forEach(
          (item, i) => visit(item, `${path}[${String(i)}]`, depth + 1),
        );
        if (def.rest !== undefined && def.rest !== null)
          visit(def.rest, `${path}[]`, depth + 1);
        return;
      case 'union':
        for (const option of Array.isArray(def.options)
          ? (def.options as unknown[])
          : [])
          visit(option, path, depth + 1);
        return;
      case 'intersection':
        visit(def.left, path, depth + 1);
        visit(def.right, path, depth + 1);
        return;
      default:
        report(path, 'unrecognized-schema'); // `file`, `template_literal`, `promise`, `function`, a future node… — FAIL CLOSED
    }
  };

  const visit = (node: unknown, path: string, depth: number): void => {
    const def = defOf(node);
    if (def === undefined) {
      report(path, 'unrecognized-schema'); // not a Zod 4 schema at all — fail closed
      return;
    }
    if (active.has(node as object) || depth > MAX_DEPTH) {
      report(path, 'recursive-schema'); // a self-referencing getter, or nesting no real DTO has
      return;
    }
    active.add(node as object);
    descend(node, def, path, depth);
    active.delete(node as object);
  };

  visit(schema, '', 0);
  return [...found.values()];
}

const isZodDtoClass = (type: unknown): type is ZodDto =>
  typeof type === 'function' &&
  (type as Partial<ZodDto>).isZodDto === true &&
  typeof (type as Partial<ZodDto>).schema === 'object';

/** Every policy violation in every DTO used by a route of the application, one finding per (DTO, path, rule). */
export function findUnboundedRouteSchemas(
  app: INestApplicationContext,
  options: SchemaPolicyAuditOptions = {},
): RouteSchemaFinding[] {
  const allow = options.allow ?? [];
  for (const entry of allow)
    if (typeof entry.reason !== 'string' || entry.reason.length < 10)
      throw new Error(
        'schema policy allowance needs a written reason (at least 10 characters) saying why this input may be unbounded',
      );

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
      const finding: RouteSchemaFinding = {
        ...f,
        dto: dto.name || 'anonymous',
        routes: [...routes].sort(),
      };
      if (!allow.some((a) => a.matches(finding))) findings.push(finding);
    }
  }
  return findings.sort((a, b) =>
    `${a.dto}.${a.path}.${a.rule}`.localeCompare(
      `${b.dto}.${b.path}.${b.rule}`,
    ),
  );
}

/** Throws one Error listing every violation — the shape a CI failure should have. */
export function assertRouteSchemasBounded(
  app: INestApplicationContext,
  options: SchemaPolicyAuditOptions = {},
): void {
  const findings = findUnboundedRouteSchemas(app, options);
  if (findings.length === 0) return;
  const lines = findings.map(
    (f) =>
      `  ${f.dto} at '${f.path}': ${f.rule} — ${HINTS[f.rule]} (used by ${f.routes.join(', ')})`,
  );
  throw new Error(
    `${findings.length} public input schema shape(s) are unbounded:\n${lines.join('\n')}`,
  );
}
