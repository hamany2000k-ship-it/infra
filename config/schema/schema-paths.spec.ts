import { z } from 'zod';
import { enumerateSchemaPaths } from './schema-paths.js';
import {
  booleanSchema,
  csvArray,
  durationSchema,
  portSchema,
} from './primitives.js';

const paths = (schema: z.ZodType): string[] =>
  [...enumerateSchemaPaths(schema)].sort();

/**
 * These pin the Zod node kinds the walker understands (`_zod.def.type`). If a Zod upgrade
 * renames one, this file fails instead of the known-path set silently shrinking.
 */
describe('enumerateSchemaPaths (Zod 4 introspection)', () => {
  it('walks nested objects', () => {
    expect(
      paths(z.object({ a: z.object({ b: z.string(), c: z.number() }) })),
    ).toEqual(['a', 'a.b', 'a.c']);
  });

  it('sees through optional / nullable / default / prefault / catch / readonly', () => {
    const inner = z.object({ x: z.string() });
    expect(paths(z.object({ o: inner.optional() }))).toEqual(['o', 'o.x']);
    expect(paths(z.object({ n: inner.nullable() }))).toEqual(['n', 'n.x']);
    expect(paths(z.object({ d: inner.default({ x: '1' }) }))).toEqual([
      'd',
      'd.x',
    ]);
    expect(paths(z.object({ p: inner.prefault({ x: '1' }) }))).toEqual([
      'p',
      'p.x',
    ]);
    expect(paths(z.object({ c: inner.catch({ x: '1' }) }))).toEqual([
      'c',
      'c.x',
    ]);
    expect(paths(z.object({ r: inner.readonly() }))).toEqual(['r', 'r.x']);
  });

  it('refinements do not hide the object (they are checks, not wrappers)', () => {
    const s = z
      .object({ a: z.object({ b: z.string() }) })
      .superRefine(() => undefined)
      .refine(() => true);
    expect(paths(s)).toEqual(['a', 'a.b']);
  });

  it('follows the OUTPUT side of a pipe (transform → object)', () => {
    const s = z.object({
      blob: z
        .string()
        .transform((v) => JSON.parse(v) as unknown)
        .pipe(z.object({ k: z.string() })),
    });
    expect(paths(s)).toEqual(['blob', 'blob.k']);
  });

  it('primitive helpers are leaves', () => {
    const s = z.object({
      port: portSchema,
      ttl: durationSchema,
      on: booleanSchema,
      list: csvArray(z.string()),
    });
    expect(paths(s)).toEqual(['list', 'on', 'port', 'ttl']);
  });

  it('unions and intersections contribute every branch', () => {
    const u = z.union([
      z.object({ a: z.string() }),
      z.object({ b: z.string() }),
    ]);
    expect(paths(z.object({ u }))).toEqual(['u', 'u.a', 'u.b']);
    const i = z.intersection(
      z.object({ a: z.string() }),
      z.object({ b: z.string() }),
    );
    expect(paths(z.object({ i }))).toEqual(['i', 'i.a', 'i.b']);
  });

  it('lazy schemas resolve, and recursion is bounded', () => {
    type Node = { child?: Node };
    const node: z.ZodType<Node> = z.lazy(() =>
      z.object({ child: node.optional() }),
    );
    expect(paths(z.object({ root: node })).length).toBeGreaterThan(2);
  });
});
