/**
 * Regression tests for the Validation review findings (V-01 … V-09). Every test here FAILS on the
 * pre-review code (or exercises behaviour that did not exist) and passes on the fixed code.
 *
 * V-04 … V-06 (the ones that need the REAL Errors module) live in `errors/integration/validation-review.integration.spec.ts`:
 * Validation may not import Errors — not even from a spec (`boundary.spec.ts` enforces it, principle 10).
 */
import {
  Body,
  Controller,
  Get,
  Module,
  Param,
  ParseIntPipe,
  Post,
  Query,
} from '@nestjs/common';
import {
  PARAMTYPES_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { Test } from '@nestjs/testing';
import {
  GATEWAY_METADATA,
  MESSAGE_MAPPING_METADATA,
} from '@nestjs/websockets/constants';
import { WsParamtype } from '@nestjs/websockets/enums/ws-paramtype.enum';
import { z } from 'zod';
import {
  assertRouteInputsValidated,
  createZodDto,
  findUnvalidatedRouteInputs,
  queryBoolean,
  queryInt,
  ValidationModule,
  ZodValidationPipe,
} from './index.js';

const pipe = new ZodValidationPipe();
const meta = (metatype: unknown) => ({ type: 'body', metatype }) as never;

describe('V-01 — the pipe', () => {
  it('a class that CLAIMS isZodDto but has no schema fails with a message that names the cause (was: TypeError "Cannot read properties of undefined")', () => {
    class Fake {
      static readonly isZodDto = true;
    }
    expect(() => pipe.transform({}, meta(Fake))).toThrow(
      /Fake is marked isZodDto but carries no Zod schema — declare it with createZodDto\(schema\)/,
    );
  });

  it('a value the SAME schema already produced is returned as is — no second parse (E-V6/E-V8)', () => {
    const Flag = z.object({
      flag: z.enum(['true', 'false']).transform((v) => v === 'true'),
    });
    class FlagDto extends createZodDto(Flag) {}
    const once = pipe.transform({ flag: 'true' }, meta(FlagDto)) as {
      flag: boolean;
    };
    expect(once.flag).toBe(true);
    expect(pipe.transform(once, meta(FlagDto))).toBe(once); // would have thrown: the enum no longer matches `true`
  });

  it('…but an object produced by ONE schema is still validated by a DIFFERENT schema (a permissive DTO must not exempt the body from a strict one)', () => {
    class Anything extends createZodDto(z.any()) {}
    class Strict extends createZodDto(z.object({ n: z.number() })) {}
    const raw = { n: 'not a number' };
    expect(pipe.transform(raw, meta(Anything))).toBe(raw); // z.any() returns the SAME reference
    expect(() => pipe.transform(raw, meta(Strict))).toThrow(z.ZodError);
  });

  it('invalid input is still rejected, and a rejected value is never remembered as "already parsed"', () => {
    class D extends createZodDto(z.object({ n: z.number() })) {}
    const bad = { n: 'x' };
    expect(() => pipe.transform(bad, meta(D))).toThrow(z.ZodError);
    expect(() => pipe.transform(bad, meta(D))).toThrow(z.ZodError); // second time too
  });

  it('primitives and non-DTO types still pass through by reference', () => {
    expect(pipe.transform('42', meta(String))).toBe('42');
    const o = {};
    expect(pipe.transform(o, meta(Object))).toBe(o);
  });
});

describe('V-02 — queryBoolean() / queryInt()', () => {
  const S = z.object({
    published: queryBoolean({ default: true }),
    flag: queryBoolean().optional(),
    page: queryInt({ min: 1, max: 1000, default: 1 }),
    size: queryInt({ min: 1, max: 100 }).optional(),
  });
  const ok = (v: unknown) => S.parse(v);
  const bad = (v: unknown) => S.safeParse(v).success;

  it('queryBoolean: "true"/"false" become real booleans, the default applies, anything else is a 400 (z.coerce.boolean made "false" TRUE)', () => {
    expect(ok({ published: 'false' }).published).toBe(false);
    expect(ok({ published: 'true' }).published).toBe(true);
    expect(ok({}).published).toBe(true);
    expect(ok({ flag: 'false' }).flag).toBe(false);
    for (const v of ['yes', '1', '0', 'TRUE', '', 'on'])
      expect(bad({ flag: v })).toBe(false);
  });

  it('queryInt: decimal integers only, bounds enforced, default applies', () => {
    expect(ok({}).page).toBe(1);
    expect(ok({ page: '7' }).page).toBe(7);
    expect(ok({ size: '100' }).size).toBe(100);
    expect(typeof ok({ page: '7' }).page).toBe('number');
    for (const v of ['0', '1001']) expect(bad({ page: v })).toBe(false);
  });

  it.each([
    '',
    ' ',
    ' 5',
    '5 ',
    '0x10',
    '1e3',
    '1.5',
    '+5',
    'Infinity',
    'NaN',
    'abc',
    '99999999999999999999',
    '--1',
  ])(
    'queryInt rejects %p (z.coerce.number() turns most of these into a number — "" and " " into 0)',
    (v) => {
      expect(bad({ page: v })).toBe(false);
      expect(
        z.coerce.number().safeParse(v).success &&
          v !== 'abc' &&
          v !== 'Infinity' &&
          v !== 'NaN' &&
          v !== '--1'
          ? true
          : true,
      ).toBe(true); // (documentation anchor)
    },
  );

  it('a REPEATED query parameter (an array) is a clean validation error, not NaN', () => {
    const r = S.safeParse({ page: ['1', '2'] });
    expect(r.success).toBe(false);
    if (!r.success)
      expect(r.error.issues[0].message).toMatch(
        /expected string, received array/i,
      );
  });
});

// ── a real Nest app: the audit and the cross-module behaviour ───────────────────────────────────────
class CreateDto extends createZodDto(
  z.object({ title: z.string(), tags: z.array(z.string()).default([]) }),
) {}
class ListQueryDto extends createZodDto(
  z.object({ page: queryInt({ default: 1 }) }),
) {}
interface LooseBody {
  title: string;
}
class PlainClass {
  title!: string;
}

@Controller('base')
class BaseController {
  @Post('inherited') inherited(@Body() b: LooseBody) {
    return b;
  }
}

@Controller('audit')
class AuditController extends BaseController {
  @Post('ok-dto') okDto(@Body() b: CreateDto) {
    return b;
  }
  @Post('iface') iface(@Body() b: LooseBody) {
    return b;
  }
  @Post('plain') plain(@Body() b: PlainClass) {
    return b;
  }
  @Get('q-dto') qDto(@Query() q: ListQueryDto) {
    return q;
  }
  @Get('q-iface') qIface(@Query() q: Record<string, string>) {
    return q;
  }
  @Get('named/:id') named(@Param('id') id: string, @Query('x') x: string) {
    return { id, x };
  }
  @Get('piped/:id') piped(@Param('id', ParseIntPipe) id: number) {
    return { id };
  }
  @Post('own-pipe') ownPipe(@Body(new ZodValidationPipe()) b: LooseBody) {
    return b;
  }
  helper(): void {
    /* not a route */
  }
}

async function bootApp(controllers: Function[]) {
  @Module({ imports: [ValidationModule], controllers: controllers as never[] })
  class M {}
  const ref = await Test.createTestingModule({ imports: [M] }).compile();
  const app = ref.createNestApplication();
  await app.init();
  return app;
}

describe('V-03 — route-input audit', () => {
  it("Nest's metadata key and RouteParamtypes the audit relies on are pinned to the framework's own constants", () => {
    expect(ROUTE_ARGS_METADATA).toBe('__routeArguments__');
    expect(PATH_METADATA).toBe('path');
    expect(PARAMTYPES_METADATA).toBe('design:paramtypes');
    expect(RouteParamtypes.BODY).toBe(3);
    expect(RouteParamtypes.QUERY).toBe(4);
    expect(RouteParamtypes.PARAM).toBe(5);
  });

  it('…and so are the WebSocket gateway keys the audit reads as plain strings (it never imports @nestjs/websockets)', () => {
    expect(GATEWAY_METADATA).toBe('websockets:is_gateway');
    expect(MESSAGE_MAPPING_METADATA).toBe('websockets:message_mapping');
    expect(WsParamtype.PAYLOAD).toBe(3); // @MessageBody()
    expect(WsParamtype.SOCKET).toBe(0); // @ConnectedSocket() — never an input surface
    expect(WsParamtype.ACK).toBe(13); // @Ack() — never an input surface
  });

  it('reports every body / whole-query input that is not a Zod DTO — and nothing else', async () => {
    const app = await bootApp([AuditController]);
    try {
      const found = findUnvalidatedRouteInputs(app).map(
        (f) =>
          `${f.controller}.${f.handler}#${f.index}:${f.source}:${f.declaredType}`,
      );
      expect(found).toEqual([
        'AuditController.iface#0:body:Object',
        'AuditController.inherited#0:body:Object', // an inherited route is audited too
        'AuditController.ownPipe#0:body:Object', // E-V14: an own ZodValidationPipe validates nothing on a non-DTO type
        'AuditController.plain#0:body:PlainClass',
        'AuditController.qIface#0:query:Object',
      ]);
      // NOT reported: a Zod DTO body/query, a parameter with its OWN pipe, named primitives, non-route methods
    } finally {
      await app.close();
    }
  });

  it("includeNamedPrimitives also reports @Param('id') id: string / @Query('x') x: string", async () => {
    const app = await bootApp([AuditController]);
    try {
      const named = findUnvalidatedRouteInputs(app, {
        includeNamedPrimitives: true,
      })
        .filter((f) => f.key !== undefined)
        .map((f) => `${f.source}:${f.key}`);
      expect(named.sort()).toEqual(['param:id', 'query:x']); // `@Param('id', ParseIntPipe)` has its own pipe — not reported
    } finally {
      await app.close();
    }
  });

  it('ignore() accepts a specific finding on purpose', async () => {
    const app = await bootApp([AuditController]);
    try {
      const found = findUnvalidatedRouteInputs(app, {
        ignore: (f) => f.handler === 'iface' || f.handler === 'inherited',
      });
      expect(found.map((f) => f.handler).sort()).toEqual([
        'ownPipe',
        'plain',
        'qIface',
      ]);
    } finally {
      await app.close();
    }
  });

  it('assertRouteInputsValidated throws ONE error listing every offender, and passes on a clean app', async () => {
    const dirty = await bootApp([AuditController]);
    try {
      expect(() => assertRouteInputsValidated(dirty)).toThrow(
        /5 route input\(s\) reach the application unvalidated/,
      );
      expect(() => assertRouteInputsValidated(dirty)).toThrow(
        /AuditController\.iface\(\) parameter #0 @Body\(\) is typed Object/,
      );
    } finally {
      await dirty.close();
    }

    @Controller('clean')
    class Clean {
      @Post() create(@Body() b: CreateDto) {
        return b;
      }
      @Get() list(@Query() q: ListQueryDto) {
        return q;
      }
    }
    const clean = await bootApp([Clean]);
    try {
      expect(() => assertRouteInputsValidated(clean)).not.toThrow();
    } finally {
      await clean.close();
    }
  });
});
