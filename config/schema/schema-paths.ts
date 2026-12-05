/**
 * Best-effort enumeration of the dotted paths a Zod schema declares.
 *
 * WHY this exists: get(path, default) must tell "registered but currently absent"
 * (→ default) from "never registered" (→ throw, §3/§8), and an absent optional
 * field leaves no trace in the validated tree.
 *
 * WHY this is not the reflection Anti-Pattern #11 forbids: that rule is about
 * classifying SECRETS by reflection, where a miss silently disables a security
 * control. Here a miss is benign — ConfigService also treats any path that
 * currently HAS a value as registered, so the worst case for an exotic wrapper
 * this walker doesn't understand is that an absent optional field throws
 * instead of returning the caller's default. Secret-ness still comes only from
 * `RegisterOptions.secretPaths`.
 *
 * ZOD 4. Introspection goes through `schema._zod.def.type` (the discriminator Zod 4
 * documents for library authors). Zod 3's `_def.typeName` ("ZodObject", …) no longer
 * exists; refinements are checks on the schema itself rather than wrapper nodes.
 * `schema-paths.spec.ts` pins the node kinds this file understands, so a Zod upgrade
 * that renames one fails a test instead of silently shrinking the known-path set.
 */
import type { ZodType } from 'zod';

interface AnyDef {
  type?: string;
  /** Object: a record (a getter in Zod 4 so that recursive shapes resolve lazily). */
  shape?: Record<string, ZodType>;
  innerType?: ZodType;
  in?: ZodType;
  out?: ZodType;
  getter?: () => ZodType;
  options?: readonly ZodType[];
  left?: ZodType;
  right?: ZodType;
}

const MAX_DEPTH = 24;

/** Wrappers whose single child is `innerType`. */
const INNER_TYPE_WRAPPERS: ReadonlySet<string> = new Set([
  'optional',
  'nullable',
  'default',
  'prefault',
  'catch',
  'readonly',
  'nonoptional',
  'success',
]);

export function enumerateSchemaPaths(schema: ZodType): Set<string> {
  const out = new Set<string>();
  walk(schema, [], out, 0);
  return out;
}

function defOf(schema: ZodType): AnyDef | undefined {
  return (schema as unknown as { _zod?: { def?: AnyDef } })._zod?.def;
}

function walk(
  schema: ZodType,
  prefix: string[],
  out: Set<string>,
  depth: number,
): void {
  if (depth > MAX_DEPTH) return;
  const def = defOf(schema);
  if (!def?.type) return;

  if (INNER_TYPE_WRAPPERS.has(def.type)) {
    if (def.innerType) walk(def.innerType, prefix, out, depth + 1);
    return;
  }

  switch (def.type) {
    case 'object': {
      for (const [key, child] of Object.entries(def.shape ?? {})) {
        const next = [...prefix, key];
        out.add(next.join('.'));
        walk(child, next, out, depth + 1);
      }
      return;
    }
    case 'pipe':
      // Follow the OUTPUT side: that is the shape get() will actually return.
      if (def.out) walk(def.out, prefix, out, depth + 1);
      return;
    case 'lazy':
      if (def.getter) walk(def.getter(), prefix, out, depth + 1);
      return;
    case 'union':
      for (const opt of def.options ?? []) walk(opt, prefix, out, depth + 1);
      return;
    case 'intersection':
      if (def.left) walk(def.left, prefix, out, depth + 1);
      if (def.right) walk(def.right, prefix, out, depth + 1);
      return;
    default:
      return; // leaf: arrays, records, primitives, transforms, …
  }
}
