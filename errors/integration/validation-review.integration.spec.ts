import { vi } from 'vitest';
/**
 * Validation review regressions that need the REAL Errors module — Validation spec §8 (the failure path) and the second
 * review's primitives (E-V13 … E-V18) proven through a real Nest + Express request.
 *
 * WHY this test lives in `errors/`, not `validation/`: Validation may not import Errors (principle 10 — a module never
 * depends on one after it; `validation/boundary.spec.ts` asserts it for production code AND for Validation's own specs).
 * The proof that the two cooperate has to be written from the side that is allowed to know both, reaching Validation
 * only through its public `index.ts`, exactly like `validation-pipe.integration.spec.ts` next to it.
 *
 * Only Config's and Logger's PROVIDERS are stubbed (the same `CONFIG_SERVICE` / `LOGGER_SERVICE` tokens Errors injects).
 */
import {
  Body,
  Controller,
  Get,
  Global,
  Module,
  Post,
  Query,
  UsePipes,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { z as z4 } from 'zod/v4';
import { CONFIG_SERVICE } from '../../config/index.js';
import { LOGGER_SERVICE } from '../../logger/index.js';
import {
  boundedArray,
  createZodDto,
  isoDateTime,
  queryBoolean,
  text,
  ValidationModule,
  ZodValidationPipe,
} from '../../validation/index.js';
import { ErrorsModule } from '../index.js';

const fakeLogger = {
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
};
@Global()
@Module({
  providers: [
    { provide: CONFIG_SERVICE, useValue: { isProduction: () => true } },
    { provide: LOGGER_SERVICE, useValue: fakeLogger },
  ],
  exports: [CONFIG_SERVICE, LOGGER_SERVICE],
})
class Layer0ProvidersStub {}

async function bootApp(controllers: Function[]) {
  @Module({
    imports: [Layer0ProvidersStub, ErrorsModule, ValidationModule],
    controllers: controllers as never[],
  })
  class M {}
  const ref = await Test.createTestingModule({ imports: [M] }).compile();
  const app = ref.createNestApplication();
  await app.init();
  return app;
}

describe('V-04..V-06 — end to end through the Errors module', () => {
  const Color = z.object({ color: z.enum(['red', 'green']) });
  class ColorDto extends createZodDto(Color) {}
  class V4Dto extends (
    createZodDto as unknown as (s: unknown) => new () => object
  )(z4.object({ n: z4.number(), nested: z4.object({ k: z4.string() }) })) {}

  @Controller('e2e')
  class E2e {
    @Post('color') color(@Body() b: ColorDto) {
      return b;
    }
    @Post('v4') v4(@Body() b: V4Dto) {
      return b;
    }
  }

  it('V-04 an invalid string is NOT reflected back at full length (90 KB in → 90 KB out before)', async () => {
    const app = await bootApp([E2e]);
    try {
      const r = await request(app.getHttpServer())
        .post('/e2e/color')
        .send({ color: 'x'.repeat(90_000) });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body).length).toBeLessThan(1_000);
      expect(r.body.details[0].message.length).toBeLessThanOrEqual(201); // 200 characters + the "…" marker
      expect(r.body.details[0].path).toBe('color');
    } finally {
      await app.close();
    }
  });

  it('V-05 an error from a different zod COPY / zod/v4 is a 400 VALIDATION_ERROR (was a 500 INTERNAL_ERROR, logged at ERROR)', async () => {
    const app = await bootApp([E2e]);
    try {
      fakeLogger.error.mockClear();
      const r = await request(app.getHttpServer())
        .post('/e2e/v4')
        .send({ n: 'abc', nested: {} });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('VALIDATION_ERROR');
      expect(
        r.body.details.map((d: { path: string }) => d.path).sort(),
      ).toEqual(['n', 'nested.k']);
      expect(fakeLogger.error).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('V-06 the double-pipe landmine is gone through a real request (APP_PIPE + @UsePipes on the same handler)', async () => {
    const Flag = z.object({ flag: queryBoolean({ default: false }) });
    class FlagDto extends createZodDto(Flag) {}
    @Controller('double')
    class Double {
      @Get() @UsePipes(ZodValidationPipe) get(@Query() q: FlagDto) {
        return q;
      }
    }
    const app = await bootApp([Double]);
    try {
      const a = await request(app.getHttpServer()).get('/double?flag=true');
      expect([a.status, a.body]).toEqual([200, { flag: true }]);
      const b = await request(app.getHttpServer()).get('/double');
      expect([b.status, b.body]).toEqual([200, { flag: false }]);
    } finally {
      await app.close();
    }
  });
});

// ── the second review's primitives, through the real stack ─────────────────────────────────────────────────────────────
describe('E-V15 … E-V17 — the input-shape primitives through a real request', () => {
  const Item = z.object({ id: z.string().uuid(), qty: z.number().int() });
  class UnboundedDto extends createZodDto(z.object({ items: z.array(Item) })) {}
  class BoundedDto extends createZodDto(
    z.object({ items: boundedArray(Item, 100) }),
  ) {}
  class WhenDto extends createZodDto(z.object({ at: isoDateTime() })) {}
  class NameDto extends createZodDto(z.object({ name: text({ max: 50 }) })) {}

  @Controller('p')
  class P {
    @Post('unbounded') unbounded(@Body() b: UnboundedDto) {
      return { n: b.items.length };
    }
    @Post('bounded') bounded(@Body() b: BoundedDto) {
      return { n: b.items.length };
    }
    @Post('when') when(@Body() b: WhenDto) {
      return { at: b.at };
    }
    @Post('name') name(@Body() b: NameDto) {
      return b;
    }
  }

  const bad = { id: 'x', qty: 'y' };
  const good = { id: '3f2b5702-7f4a-4a2e-9c1b-0d2f0d5a1111', qty: 1 };

  it('a huge invalid array is answered with the capped detail list (50 + 1), never one detail per failing element', async () => {
    const app = await bootApp([P]);
    try {
      const r = await request(app.getHttpServer())
        .post('/p/unbounded')
        .send({ items: Array.from({ length: 2_000 }, () => bad) });
      expect(r.status).toBe(400);
      expect(r.body.details.length).toBeLessThanOrEqual(51);
    } finally {
      await app.close();
    }
  });

  it('boundedArray: an oversized array is ONE `items` detail — the 2,000 elements are never examined', async () => {
    const app = await bootApp([P]);
    try {
      const r = await request(app.getHttpServer())
        .post('/p/bounded')
        .send({ items: Array.from({ length: 2_000 }, () => bad) });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('VALIDATION_ERROR');
      expect(r.body.details.map((d: { path: string }) => d.path)).toEqual([
        'items',
      ]);
    } finally {
      await app.close();
    }
  });

  it('boundedArray: inside the limit it behaves like z.array — element errors keep their paths, valid input passes', async () => {
    const app = await bootApp([P]);
    try {
      const wrong = await request(app.getHttpServer())
        .post('/p/bounded')
        .send({ items: [good, bad] });
      expect(wrong.status).toBe(400);
      expect(
        wrong.body.details.map((d: { path: string }) => d.path).sort(),
      ).toEqual(['items.1.id', 'items.1.qty']);
      const ok = await request(app.getHttpServer())
        .post('/p/bounded')
        .send({ items: [good, good] });
      expect([ok.status, ok.body]).toEqual([201, { n: 2 }]);
    } finally {
      await app.close();
    }
  });

  it('isoDateTime: null, a rolled-over day and a zone-less time are 400s; a real instant arrives as a Date', async () => {
    const app = await bootApp([P]);
    try {
      for (const at of [
        null,
        true,
        0,
        '1',
        '2026-02-31T10:00:00Z',
        '2026-10-25T10:00:00',
        '2026-10-25',
      ]) {
        const r = await request(app.getHttpServer())
          .post('/p/when')
          .send({ at });
        expect([JSON.stringify(at), r.status]).toEqual([
          JSON.stringify(at),
          400,
        ]);
        expect(r.body.details.map((d: { path: string }) => d.path)).toEqual([
          'at',
        ]);
      }
      const ok = await request(app.getHttpServer())
        .post('/p/when')
        .send({ at: '2026-10-25T10:00:00+02:00' });
      expect([ok.status, ok.body.at]).toEqual([
        201,
        '2026-10-25T08:00:00.000Z',
      ]);
    } finally {
      await app.close();
    }
  });

  it('text: a NUL or a newline in a single-line field is a 400 (it used to reach PostgreSQL); the accepted value is returned untouched', async () => {
    const app = await bootApp([P]);
    try {
      for (const name of ['a\u0000b', 'line1\nline2']) {
        const r = await request(app.getHttpServer())
          .post('/p/name')
          .send({ name });
        expect(r.status).toBe(400);
        expect(r.body.details.map((d: { path: string }) => d.path)).toEqual([
          'name',
        ]);
      }
      const ok = await request(app.getHttpServer())
        .post('/p/name')
        .send({ name: '  Dr. Amal  ' });
      expect([ok.status, ok.body]).toEqual([201, { name: '  Dr. Amal  ' }]); // never trimmed: Validation does not rewrite
    } finally {
      await app.close();
    }
  });
});
