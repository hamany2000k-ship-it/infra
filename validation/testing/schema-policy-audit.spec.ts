/**
 * The schema policy audit — E-V15. Three groups: (1) the Zod internals the walker reads are PINNED against the installed
 * Zod, (2) every rule trips on the smallest schema that should trip it and stays silent on everything this module ships,
 * (3) the route-level audit over a real Nest application.
 */
import {
  Body,
  Controller,
  Get,
  Module,
  Post,
  Query,
  type Type,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';
import {
  assertRouteSchemasBounded,
  boundedArray,
  createZodDto,
  findUnboundedRouteSchemas,
  inspectSchemaBounds,
  isoDate,
  isoDateTime,
  queryBoolean,
  queryInt,
  text,
  type SchemaPolicyRule,
} from '../index.js';

const rules = (schema: unknown): string[] =>
  inspectSchemaBounds(schema)
    .map((f) => `${f.path}:${f.rule}`)
    .sort();

/** `schema._zod.def` — the Zod 4 definition the walker reads (typed loosely on purpose: it is what the audit sees). */
const defOf = (schema: unknown) =>
  (schema as { _zod: { def: Record<string, any> } })._zod.def;
const typeOf = (schema: unknown): string => defOf(schema).type as string;
const checkNames = (schema: unknown): string[] =>
  (defOf(schema).checks ?? []).map(
    (c: { _zod: { def: { check: string } } }) => c._zod.def.check,
  );

describe('the Zod 4 internals the walker reads are pinned to the installed Zod', () => {
  it.each([
    ['object', z.object({})],
    ['array', z.array(z.string())],
    ['pipe', z.string().pipe(z.string())],
    ['pipe', z.string().transform((v) => v)], // `.transform()` is a pipe whose `out` is a `transform` node
    ['string', z.string()],
    ['record', z.record(z.string(), z.string())],
    ['map', z.map(z.string(), z.string())],
    ['set', z.set(z.string())],
    ['any', z.any()],
    ['unknown', z.unknown()],
    ['lazy', z.lazy(() => z.string())],
    ['tuple', z.tuple([z.string()])],
    ['union', z.union([z.string(), z.number()])],
    [
      'union',
      z.discriminatedUnion('k', [
        z.object({ k: z.literal('a') }),
        z.object({ k: z.literal('b') }),
      ]),
    ],
    ['intersection', z.intersection(z.object({}), z.object({}))],
    ['optional', z.string().optional()],
    ['nullable', z.string().nullable()],
    ['default', z.string().default('x')],
    ['prefault', z.string().prefault('x')],
    ['catch', z.string().catch('x')],
    ['readonly', z.string().readonly()],
    ['nonoptional', z.string().optional().nonoptional()],
    ['string', z.string().brand<'B'>()], // a brand is type-only: the node stays a string
    ['string', z.string().refine(() => true)], // a refinement is a CHECK on the same node, not a wrapper (Zod 3's ZodEffects)
    ['custom', z.custom<string>(() => true)],
    ['number', z.number().int()],
    ['enum', z.enum(['a', 'b'])],
    ['literal', z.literal('a')],
    ['file', z.file()],
    ['template_literal', z.templateLiteral(['a', z.string()])],
  ])('a %s node is still reported as _zod.def.type', (name, schema) => {
    expect(typeOf(schema)).toBe(name);
  });

  it('the fields read from the defs have the shapes the walker assumes', () => {
    const arr = z.array(z.unknown()).max(3);
    expect(typeOf(defOf(arr).element)).toBe('unknown');
    expect(checkNames(arr)).toEqual(['max_length']);
    expect(checkNames(z.array(z.unknown()))).toEqual([]);
    expect(typeof defOf(z.object({ a: z.string() })).shape).toBe('object');
    expect(typeOf(defOf(z.object({}).passthrough()).catchall)).toBe('unknown'); // passthrough / looseObject = catchall(unknown)
    expect(typeOf(defOf(z.looseObject({})).catchall)).toBe('unknown');
    expect(typeOf(defOf(z.object({}).strict()).catchall)).toBe('never');
    expect(typeOf(defOf(z.object({}).catchall(z.string())).catchall)).toBe(
      'string',
    );
    expect(defOf(z.object({})).catchall).toBeUndefined(); // the default object STRIPS unknown keys — not reported
    expect(checkNames(z.set(z.string()))).toEqual([]);
    expect(checkNames(z.set(z.string()).max(2))).toEqual(['max_size']);
    const pipe = defOf(z.string().pipe(z.string()));
    expect([typeOf(pipe.in), typeOf(pipe.out)]).toEqual(['string', 'string']);
    expect(typeOf(defOf(z.string().transform((v) => v)).out)).toBe('transform');
    expect(typeOf(defOf(z.string().default('x')).innerType)).toBe('string');
    expect(typeOf(defOf(z.tuple([z.string()], z.number())).rest)).toBe(
      'number',
    );
    expect(defOf(z.tuple([z.string()])).items).toHaveLength(1);
    expect(
      defOf(
        z.discriminatedUnion('k', [
          z.object({ k: z.literal('a') }),
          z.object({ k: z.literal('b') }),
        ]),
      ).options,
    ).toHaveLength(2);
    expect(typeOf(defOf(z.record(z.string(), z.number())).valueType)).toBe(
      'number',
    );
    expect(typeOf(defOf(z.set(z.string())).valueType)).toBe('string');
    const [left, right] = [
      defOf(z.intersection(z.object({}), z.object({}))).left,
      defOf(z.intersection(z.object({}), z.object({}))).right,
    ];
    expect([typeOf(left), typeOf(right)]).toEqual(['object', 'object']);
  });

  it.each([
    ['max', z.string().max(5), 'max_length'],
    ['length', z.string().length(5), 'length_equals'],
  ])('the string check "%s" is still named %s', (_what, schema, name) => {
    expect(checkNames(schema)).toEqual([name]);
  });

  // The audit trusts a format to cap the length ONLY if its own pattern does. Pinned against the real Zod: the format name is
  // what `_zod.def.format` says, a valid sample parses, and the same sample with 5 000 extra characters does NOT.
  it.each([
    ['uuid', z.uuid(), '123e4567-e89b-12d3-a456-426614174000'],
    ['guid', z.guid(), '123e4567-e89b-12d3-a456-426614174000'],
    ['ulid', z.ulid(), '01ARZ3NDEKTSV4RRFFQ69G5FAV'],
    ['nanoid', z.nanoid(), 'V1StGXR8_Z5jdHi6B-myT'],
    ['xid', z.xid(), '9m4e2mr0ui3e8a215n4g'],
    ['ksuid', z.ksuid(), '0ujsswThIGTUYm2K8FjOOfXtY1K'],
    ['ipv4', z.ipv4(), '192.168.0.1'],
    ['ipv6', z.ipv6(), '2001:db8::1'],
    ['cidrv4', z.cidrv4(), '10.0.0.0/8'],
    ['cidrv6', z.cidrv6(), '2001:db8::/32'],
    ['mac', z.mac(), '00:1A:2B:3C:4D:5E'],
    ['e164', z.e164(), '+14155552671'],
    ['date', z.iso.date(), '2026-01-02'],
  ])(
    'the format "%s" is named that and is bounded by its own pattern',
    (format, schema, sample) => {
      expect(defOf(schema).format).toBe(format);
      expect(schema.safeParse(sample).success).toBe(true);
      expect(schema.safeParse(`${sample}${'0'.repeat(5000)}`).success).toBe(
        false,
      );
      expect(schema.safeParse(`${'0'.repeat(5000)}${sample}`).success).toBe(
        false,
      );
      expect(rules(z.object({ v: schema }))).toEqual([]);
      // …and the deprecated `z.string().uuid()` spelling (a check on a plain string) where Zod still offers it (not for `mac` / `e164`).
      const method = (
        z.string() as unknown as Record<string, (() => z.ZodType) | undefined>
      )[format];
      if (typeof method === 'function')
        expect(rules(z.object({ v: method.call(z.string()) }))).toEqual([]);
    },
  );

  // …and the formats that are NOT in the set really are unbounded (cuid2, base64, hex accept 5 000 characters as measured),
  // so the audit must keep asking for a `.max()`.
  it.each([
    ['cuid2', z.cuid2()],
    ['base64', z.base64()],
    ['hex', z.hex()],
    ['email', z.email()],
    ['url', z.url()],
    ['datetime', z.iso.datetime()],
  ])(
    'the format "%s" is NOT trusted to cap the length — it still needs .max()',
    (_format, schema) => {
      expect(rules(z.object({ v: schema }))).toEqual(['v:unbounded-string']);
      expect(rules(z.object({ v: schema.max(100) }))).toEqual([]);
    },
  );
});

describe('inspectSchemaBounds — each rule trips on the smallest schema that should trip it', () => {
  const cases: Array<[SchemaPolicyRule, string, unknown, string[]]> = [
    [
      'unbounded-array',
      'a bare array',
      z.object({ items: z.array(z.number()) }),
      ['items:unbounded-array'],
    ],
    [
      'unbounded-array',
      'an array with .max() — a bare .max() still parses every element',
      z.object({ items: z.array(z.number()).max(5) }),
      ['items:unbounded-array'],
    ],
    [
      'unbounded-array',
      'an array at the root',
      z.array(z.number()),
      ['(root):unbounded-array'],
    ],
    [
      'unbounded-array',
      'an array inside an array element',
      z.object({ a: boundedArray(z.object({ b: z.array(z.number()) }), 2) }),
      ['a[].b:unbounded-array'],
    ],
    [
      'unbounded-string',
      'a bare string',
      z.object({ name: z.string() }),
      ['name:unbounded-string'],
    ],
    [
      'unbounded-string',
      'an email with no cap',
      z.object({ e: z.email() }),
      ['e:unbounded-string'],
    ],
    [
      'unbounded-string',
      'an email (string-method spelling) with no cap',
      z.object({ e: z.string().email() }),
      ['e:unbounded-string'],
    ],
    [
      'unbounded-string',
      'a regex-only string',
      z.object({ c: z.string().regex(/^[a-z]+$/) }),
      ['c:unbounded-string'],
    ],
    [
      'unbounded-string',
      'a datetime string with no cap',
      z.object({ t: z.iso.datetime() }),
      ['t:unbounded-string'],
    ],
    [
      'unbounded-record',
      'a record',
      z.object({ meta: z.record(z.string().max(5), z.string().max(5)) }),
      ['meta:unbounded-record'],
    ],
    [
      'unbounded-record',
      'a record whose VALUES are also unbounded',
      z.object({ meta: z.record(z.string().max(5), z.string()) }),
      ['meta:unbounded-record', 'meta{}:unbounded-string'],
    ],
    [
      'unbounded-collection',
      'a map',
      z.object({ m: z.map(z.string().max(3), z.string().max(3)) }),
      ['m:unbounded-collection'],
    ],
    [
      'unbounded-collection',
      'a set without .max()',
      z.object({ s: z.set(z.string().max(3)) }),
      ['s:unbounded-collection'],
    ],
    [
      'passthrough-object',
      '.passthrough()',
      z.object({ a: z.string().max(3) }).passthrough(),
      ['(root):passthrough-object'],
    ],
    [
      'passthrough-object',
      'z.looseObject()',
      z.looseObject({ a: z.string().max(3) }),
      ['(root):passthrough-object'],
    ],
    [
      'passthrough-object',
      '.catchall()',
      z.object({ a: z.string().max(3) }).catchall(z.string().max(3)),
      ['(root):passthrough-object'],
    ],
    [
      'passthrough-object',
      '.catchall() whose values are unbounded',
      z.object({}).catchall(z.string()),
      ['(root):passthrough-object', '*:unbounded-string'],
    ],
    ['unbounded-any', 'z.any()', z.object({ x: z.any() }), ['x:unbounded-any']],
    [
      'unbounded-any',
      'z.unknown()',
      z.object({ x: z.unknown() }),
      ['x:unbounded-any'],
    ],
    [
      'unbounded-any',
      'z.custom()',
      z.object({ x: z.custom<string>(() => true) }),
      ['x:unbounded-any'],
    ],
    [
      'recursive-schema',
      'z.lazy()',
      z.object({ tree: z.lazy(() => z.object({ a: z.string().max(3) })) }),
      ['tree:recursive-schema'],
    ],
    [
      'recursive-schema',
      'z.json() (a lazy schema)',
      z.object({ j: z.json() }),
      ['j:recursive-schema'],
    ],
    [
      'unrecognized-schema',
      'a z.file()',
      z.object({ f: z.file() }),
      ['f:unrecognized-schema'],
    ],
    [
      'unrecognized-schema',
      'a template literal (a string with an open-ended pattern)',
      z.object({ t: z.templateLiteral(['a', z.string()]) }),
      ['t:unrecognized-schema'],
    ],
  ];
  it.each(cases)('[%s] %s', (_rule, _what, schema, expected) => {
    expect(rules(schema)).toEqual(expected.sort());
  });

  it('a truly recursive z.lazy schema is reported once and the walk TERMINATES (z.lazy is never descended into)', () => {
    type Node = { child?: Node };
    const Node: z.ZodType<Node> = z.lazy(() =>
      z.object({ child: Node.optional() }),
    );
    expect(rules(Node)).toEqual(['(root):recursive-schema']);
  });

  it('a self-referencing GETTER (Zod 4 recursion without z.lazy) is reported and the walk TERMINATES', () => {
    const Category = z.object({
      name: z.string().max(10),
      get children() {
        return z.array(Category);
      },
    });
    const found = rules(Category);
    expect(found).toContain('children[]:recursive-schema');
    expect(found).toContain('children:unbounded-array');
  });

  it('descends through every wrapper — optional, nullable, default, prefault, catch, readonly, brand, refine, transform, pipe, union, discriminated union, intersection, tuple', () => {
    const bare = z.string();
    const S = z.object({
      a: bare.optional(),
      b: bare.nullable(),
      c: bare.default('x'),
      d: bare.catch('x'),
      e: bare.readonly(),
      f: bare.brand<'B'>(),
      g: bare.refine(() => true),
      h: bare.transform((v) => v),
      i: bare.pipe(z.string()),
      p: bare.prefault('x'),
      j: z.union([bare, z.number()]),
      k: z.intersection(z.object({ a: bare }), z.object({ b: z.number() })),
      l: z.tuple([bare, z.number()], bare),
      m: z.discriminatedUnion('t', [
        z.object({ t: z.literal('x'), v: bare }),
        z.object({ t: z.literal('y') }),
      ]),
    });
    expect(rules(S)).toEqual(
      [
        'a',
        'b',
        'c',
        'd',
        'e',
        'f',
        'g',
        'h',
        'i',
        'j',
        'k.a',
        'l[0]',
        'l[]',
        'm.v',
        'p',
      ]
        .map((p) => `${p}:unbounded-string`)
        .sort(),
    );
  });

  it('a schema SHARED by two fields is reported at BOTH paths (fixing the shared schema fixes both — but both are named)', () => {
    const Name = z.string();
    expect(rules(z.object({ first: Name, last: Name }))).toEqual([
      'first:unbounded-string',
      'last:unbounded-string',
    ]);
  });

  it('everything this module ships passes: boundedArray, isoDate, isoDateTime, text, queryInt, queryBoolean, uuid, enums, numbers, literals, strict objects', () => {
    const S = z.strictObject({
      items: boundedArray(
        z.object({
          id: z.uuid(),
          qty: z.number().int(),
          kind: z.enum(['a', 'b']),
        }),
        100,
      ),
      maybe: boundedArray(z.string().max(10), 5).optional(),
      withDefault: boundedArray(z.string().max(10), 5).default([]),
      when: isoDateTime(),
      day: isoDate(),
      note: text({ max: 2000, multiline: true }),
      name: text({ max: 80 }),
      loud: text({ max: 80, allowFormatCharacters: true }),
      page: queryInt({ min: 1, max: 1000, default: 1 }),
      size: queryInt({ max: 100 }),
      flag: queryBoolean({ default: false }),
      n: z.number(),
      b: z.boolean(),
      lit: z.literal('x'),
      id: z.uuid(),
      short: z.string().max(5).default('x'),
      nested: z.strictObject({ k: z.string().length(3) }),
    });
    expect(rules(S)).toEqual([]);
  });

  it('the bound markers survive wrapping and cloning (.describe(), .optional(), .default(), .prefault(), .meta())', () => {
    expect(
      rules(
        z.object({
          p: queryInt({ max: 5 }).describe('page'),
          q: queryInt({ max: 5 }).optional(),
          r: isoDate().describe('d').optional(),
          s: queryInt({ max: 5 }).meta({ title: 't' }),
        }),
      ),
    ).toEqual([]);
  });

  it('FAILS CLOSED: a Zod 3 schema, a value that is not a schema and a malformed node are all `unrecognized-schema`, never "fine"', () => {
    for (const v of [
      z3.object({ a: z3.string().max(3) }),
      undefined,
      null,
      0,
      'x',
      {},
      [],
      () => 1,
      { _zod: null },
      { _zod: {} },
      { _zod: { def: {} } },
      { _zod: { def: { type: 5 } } },
      { _zod: { def: { type: 'from-the-future' } } },
    ]) {
      expect(inspectSchemaBounds(v)).toEqual([
        { path: '(root)', rule: 'unrecognized-schema' },
      ]);
    }
  });

  it('a Zod 3 schema NESTED in a Zod 4 object is reported at its path (an old import slipping into a new DTO)', () => {
    expect(
      rules(z.object({ old: z3.string().max(3), ok: z.string().max(3) })),
    ).toEqual(['old:unrecognized-schema']);
  });

  it('is total: never throws on anything that is not a schema', () => {
    for (const v of [
      undefined,
      null,
      0,
      'x',
      {},
      [],
      () => 1,
      { _zod: null },
      { _zod: { def: { type: 'object' } } },
      { _zod: { def: { type: 'array' } } },
    ])
      expect(() => inspectSchemaBounds(v)).not.toThrow();
  });

  it('the finding path of the root is "(root)"', () => {
    expect(inspectSchemaBounds(z.string())).toEqual([
      { path: '(root)', rule: 'unbounded-string' },
    ]);
  });
});

describe('route-level audit over a real application', () => {
  class BadBodyDto extends createZodDto(
    z.object({ tags: z.array(z.string().max(5)), note: z.string() }),
  ) {}
  class GoodBodyDto extends createZodDto(
    z.object({
      tags: boundedArray(z.string().max(5), 5),
      note: text({ max: 100 }),
    }),
  ) {}
  class LooseQueryDto extends createZodDto(z.object({ q: z.string() })) {}
  interface Plain {
    x: string;
  }

  @Controller('a')
  class A {
    @Post() create(@Body() b: BadBodyDto) {
      return b;
    }
    @Post('again') again(@Body() b: BadBodyDto) {
      return b;
    }
    @Get() list(@Query() q: LooseQueryDto) {
      return q;
    }
    @Post('good') good(@Body() b: GoodBodyDto) {
      return b;
    }
    @Post('plain') plain(@Body() b: Plain) {
      return b;
    } // not a DTO — the ROUTE audit's concern, not this one's
  }
  @Controller('clean')
  class Clean {
    @Post() good(@Body() b: GoodBodyDto) {
      return b;
    }
  }

  async function boot(controllers: Type[]) {
    @Module({ controllers })
    class M {}
    const app = (
      await Test.createTestingModule({ imports: [M] }).compile()
    ).createNestApplication();
    await app.init();
    return app;
  }

  it('reports one finding per (DTO, path, rule), lists EVERY route that uses the DTO, and ignores non-DTO parameters', async () => {
    const app = await boot([A]);
    try {
      expect(
        findUnboundedRouteSchemas(app).map((f) => ({
          dto: f.dto,
          path: f.path,
          rule: f.rule,
          routes: f.routes,
        })),
      ).toEqual([
        {
          dto: 'BadBodyDto',
          path: 'note',
          rule: 'unbounded-string',
          routes: ['A.again', 'A.create'],
        },
        {
          dto: 'BadBodyDto',
          path: 'tags',
          rule: 'unbounded-array',
          routes: ['A.again', 'A.create'],
        },
        {
          dto: 'LooseQueryDto',
          path: 'q',
          rule: 'unbounded-string',
          routes: ['A.list'],
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it('assertRouteSchemasBounded throws ONE error that names the DTO, the path, the rule, the fix and the routes', async () => {
    const app = await boot([A]);
    try {
      expect(() => assertRouteSchemasBounded(app)).toThrow(
        /3 public input schema shape\(s\) are unbounded/,
      );
      expect(() => assertRouteSchemasBounded(app)).toThrow(
        /BadBodyDto at 'tags': unbounded-array — use boundedArray\(item, max\)/,
      );
      expect(() => assertRouteSchemasBounded(app)).toThrow(
        /used by A\.again, A\.create/,
      );
    } finally {
      await app.close();
    }
  });

  it('passes on a clean application', async () => {
    const app = await boot([Clean]);
    try {
      expect(() => assertRouteSchemasBounded(app)).not.toThrow();
    } finally {
      await app.close();
    }
  });

  it('allow: an exception is accepted only with a written reason, and only the matching finding is silenced', async () => {
    const app = await boot([A]);
    try {
      const allowed = findUnboundedRouteSchemas(app, {
        allow: [
          {
            reason:
              'free-text search box, the HTTP layer caps the whole query string',
            matches: (f) => f.dto === 'LooseQueryDto',
          },
        ],
      });
      expect(allowed.map((f) => f.dto)).toEqual(['BadBodyDto', 'BadBodyDto']);
    } finally {
      await app.close();
    }
  });

  it.each(['', 'ok', 'short', '         '])(
    'an allowance with the reason %j is refused — an exception nobody can explain is a bug',
    async (reason) => {
      const app = await boot([A]);
      try {
        expect(() =>
          findUnboundedRouteSchemas(app, {
            allow: [{ reason, matches: () => true }],
          }),
        ).toThrow(/needs a written reason/);
      } finally {
        await app.close();
      }
    },
  );
});
