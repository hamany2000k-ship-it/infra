import { vi } from 'vitest';
/**
 * The route-input audit's two hardenings — E-V13 (the pipe must actually be switched on) and E-V14 (an own
 * `ZodValidationPipe` on a non-DTO type validates nothing). The original audit behaviour is pinned by V-03 in
 * `review-regressions.spec.ts`.
 */
import {
  Body,
  Controller,
  Get,
  Module,
  Post,
  Query,
  type PipeTransform,
  type Type,
} from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import {
  assertRouteInputsValidated,
  createZodDto,
  findUnvalidatedRouteInputs,
  isValidationPipeRegistered,
  ValidationModule,
  ZodValidationPipe,
} from '../index.js';

/** Stands in for any other pipe an author attaches on purpose (ParseUUIDPipe, ParseArrayPipe…) — those need packages this repo does not install. */
class OtherPipe implements PipeTransform {
  transform(value: unknown) {
    return value;
  }
}
class OkDto extends createZodDto(z.object({ n: z.number() })) {}
interface Loose {
  n: number;
}

async function boot(
  controllers: Type[],
  imports: Type[] = [],
  providers: unknown[] = [],
) {
  @Module({ imports, controllers, providers: providers as never[] })
  class M {}
  const app = (
    await Test.createTestingModule({ imports: [M] }).compile()
  ).createNestApplication();
  app.useLogger(false); // an invalid body in the "it is real" test makes Nest's default handler log the ZodError — expected, not interesting
  await app.init();
  return app;
}

describe('E-V13 — the audit proves the pipe is registered, not just that the types look right', () => {
  const handled = vi.fn();
  @Controller('x')
  class Clean {
    @Post() p(@Body() b: OkDto) {
      handled(b);
      return b;
    }
    @Get() g(@Query() q: OkDto) {
      return q;
    }
  }

  it('isValidationPipeRegistered: true with ValidationModule, false without it', async () => {
    const withModule = await boot([Clean], [ValidationModule]);
    const without = await boot([Clean]);
    try {
      expect(isValidationPipeRegistered(withModule)).toBe(true);
      expect(isValidationPipeRegistered(without)).toBe(false);
    } finally {
      await withModule.close();
      await without.close();
    }
  });

  it('…and true when an application registers the pipe itself through APP_PIPE', async () => {
    const app = await boot(
      [Clean],
      [],
      [{ provide: APP_PIPE, useClass: ZodValidationPipe }],
    );
    try {
      expect(isValidationPipeRegistered(app)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('assertRouteInputsValidated FAILS on a fully DTO-typed app whose pipe is not registered (it used to pass: every invalid body returned 2xx)', async () => {
    const app = await boot([Clean]);
    try {
      expect(findUnvalidatedRouteInputs(app)).toEqual([]); // every type "looks right" — which is exactly why the old audit was green
      expect(() => assertRouteInputsValidated(app)).toThrow(
        /No ZodValidationPipe is registered/,
      );
      expect(() => assertRouteInputsValidated(app)).toThrow(
        /Import ValidationModule in AppModule/,
      );
    } finally {
      await app.close();
    }
  });

  it('passes when the pipe is registered, and requireGlobalPipe: false opts out explicitly', async () => {
    const withModule = await boot([Clean], [ValidationModule]);
    const without = await boot([Clean]);
    try {
      expect(() => assertRouteInputsValidated(withModule)).not.toThrow();
      expect(() =>
        assertRouteInputsValidated(without, { requireGlobalPipe: false }),
      ).not.toThrow();
    } finally {
      await withModule.close();
      await without.close();
    }
  });

  it('reports BOTH problems in ONE error when the pipe is missing and a type is wrong', async () => {
    @Controller('mixed')
    class Mixed {
      @Post() p(@Body() b: Loose) {
        return b;
      }
    }
    const app = await boot([Mixed]);
    try {
      let message = '';
      try {
        assertRouteInputsValidated(app);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/No ZodValidationPipe is registered/);
      expect(message).toMatch(
        /1 route input\(s\) reach the application unvalidated/,
      );
    } finally {
      await app.close();
    }
  });

  it('the failure it protects against is real: WITHOUT the module an invalid body reaches the handler; WITH it, it does not', async () => {
    const withModule = await boot([Clean], [ValidationModule]);
    const without = await boot([Clean]);
    try {
      handled.mockClear();
      await request(without.getHttpServer())
        .post('/x')
        .send({ n: 'not-a-number' });
      expect(handled).toHaveBeenCalledTimes(1); // reached the handler unvalidated — and the old audit was green
      handled.mockClear();
      await request(withModule.getHttpServer())
        .post('/x')
        .send({ n: 'not-a-number' });
      expect(handled).not.toHaveBeenCalled();
    } finally {
      await withModule.close();
      await without.close();
    }
  });
});

describe('E-V14 — an own ZodValidationPipe on a non-DTO type is a finding', () => {
  @Controller('own')
  class Own {
    @Post('inst-iface') a(@Body(new ZodValidationPipe()) b: Loose) {
      return b;
    }
    @Post('class-iface') b(@Body(ZodValidationPipe) b: Loose) {
      return b;
    }
    @Post('inst-dto') c(@Body(new ZodValidationPipe()) b: OkDto) {
      return b;
    }
    @Post('other-pipe') d(@Body(new OtherPipe()) b: number[]) {
      return b;
    }
    @Post('both') e(
      @Body(new ZodValidationPipe(), new OtherPipe()) b: number[],
    ) {
      return b;
    }
  }

  it('reports `@Body(new ZodValidationPipe()) b: Interface` and `@Body(ZodValidationPipe) b: Interface` — and only those', async () => {
    const app = await boot([Own], [ValidationModule]);
    try {
      const found = findUnvalidatedRouteInputs(app);
      expect(found.map((f) => `${f.handler}:${f.declaredType}`)).toEqual([
        'a:Object',
        'b:Object',
      ]);
      expect(
        found.every((f) => /own ZodValidationPipe/.test(f.note ?? '')),
      ).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('a DTO type with the pipe (harmless double parse) and ANOTHER pipe (an explicit author decision) are still accepted', async () => {
    const app = await boot([Own], [ValidationModule]);
    try {
      const handlers = findUnvalidatedRouteInputs(app).map((f) => f.handler);
      expect(handlers).not.toContain('c');
      expect(handlers).not.toContain('d');
      expect(handlers).not.toContain('e');
    } finally {
      await app.close();
    }
  });

  it('the thrown message says WHY it is a finding', async () => {
    const app = await boot([Own], [ValidationModule]);
    try {
      expect(() => assertRouteInputsValidated(app)).toThrow(
        /typed Object — not a createZodDto\(\) class \(it carries its own ZodValidationPipe, which only validates createZodDto\(\) classes\)/,
      );
    } finally {
      await app.close();
    }
  });

  it('…and the claim itself is true: the pipe leaves a non-DTO parameter untouched', () => {
    const pipe = new ZodValidationPipe();
    const raw = { n: 'definitely not a number', extra: 1 };
    expect(pipe.transform(raw, { type: 'body', metatype: Object })).toBe(raw);
  });
});
