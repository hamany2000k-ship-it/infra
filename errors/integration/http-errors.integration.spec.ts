import { vi } from 'vitest';
/**
 * HTTP ⇄ Errors integration — the failures HTTP produces BEFORE a controller (and therefore before Errors' usual path) can run:
 * body-parser rejections (413 / 415 / 400), the request timeout (503) and the webhook guard's "no secret configured" (503).
 *
 * WHY this test lives in `errors/`, not `http/`: HTTP and Errors are Layer 1 siblings and may not import one another
 * (`http/boundary.spec.ts` and `errors/boundary.spec.ts` both assert it). The proof that they nonetheless cooperate has to be
 * written from a place that is allowed to know both — the same convention as `validation-pipe.integration.spec.ts` next to it.
 *
 * What this pins (each producer's own spec pins its side; THIS pins that the two sides agree):
 *  - a body-parser 413 / 415 / 400 reaches Errors' REAL `GlobalExceptionFilter` and comes out as the §5 `ErrorResponseBody`
 *    with Errors' own codes — and the JSON parser's internal message never reaches the client;
 *  - the timeout middleware writes its 503 DIRECTLY (a raw `app.use()` middleware sits outside Nest's filter), so its wire shape
 *    is hand-built in `http/middleware/timeout.middleware.ts`. It must stay identical to what Errors produces for a
 *    `ServiceUnavailableError`; this test compares the two live, so a change to either side fails here, not in production;
 *  - in production, the webhook guard's 503 text ("secret is not configured") is replaced by Errors' fixed 5xx text.
 *
 * Only Config's and Logger's PROVIDERS are stubbed (the same tokens Errors itself injects). HTTP's real `configureHttpPlatform`
 * (CORS, drain, timeout, compression, body parsers, error normalizer) is applied to a real Nest/Express app.
 */
import {
  Body,
  Controller,
  Get,
  Global,
  Injectable,
  Module,
  Post,
  UseGuards,
  type INestApplication,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Server } from 'node:http';
import request from 'supertest';
import { CONFIG_SERVICE } from '../../config/index.js';
import {
  configureHttpPlatform,
  WebhookVerificationGuard,
  type HttpConfig,
} from '../../http/index.js';
import { LOGGER_SERVICE } from '../../logger/index.js';
import {
  ErrorsModule,
  ServiceUnavailableError,
  type ErrorResponseBody,
} from '../index.js';

const httpConfig = (
  over: { bodyLimit?: number; requestMs?: number } = {},
): HttpConfig => ({
  cors: {
    origins: ['https://app.example.com'],
    credentials: false,
    maxAgeSeconds: 600,
  },
  bodyLimit: over.bodyLimit ?? 1024, // bytes — the config schema parses "1kb" at boot
  urlencoded: { extended: false, parameterLimit: 100 },
  rawBody: { paths: [] },
  timeout: {
    requestMs: over.requestMs ?? 80,
    streamPaths: [],
    streamMaxMs: 3_600_000,
  },
  clientVersionHeader: 'x-client-version',
  health: {
    exposeDetails: false,
    failWithoutProvider: false,
    readinessCacheMs: 0,
    readinessTimeoutMs: 1000,
  },
  shutdown: { drainDelayMs: 0, timeoutMs: 30_000, closeTimeoutMs: 10_000 },
});

const makeLoggerStub = () => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
});
type LoggerStub = ReturnType<typeof makeLoggerStub>;
let logger: LoggerStub;
let production = false;
let cfg: HttpConfig;

/** Stands in for the Layer 0 providers ErrorsModule and HTTP inject. Global, like the real Config/Logger modules. */
@Global()
@Module({
  providers: [
    {
      provide: CONFIG_SERVICE,
      useFactory: () => ({
        isProduction: () => production,
        getEnvironment: () => (production ? 'production' : 'test'), // the mapper reads it for every 5xx (review F-04/F-06); without it a 503 silently becomes a generic 500
        getNamespace: () => cfg,
        has: () => false, // no security.trustProxy, no security.webhookSigning.* registered
        get: () => undefined,
      }),
    },
    { provide: LOGGER_SERVICE, useFactory: () => logger },
  ],
  exports: [CONFIG_SERVICE, LOGGER_SERVICE],
})
class Layer0ProvidersStub {}

/** A real subclass of HTTP's guard; with no `security.webhookSigning.secret` it must answer 503 before verifying anything. */
@Injectable()
class UnconfiguredWebhookGuard extends WebhookVerificationGuard {
  protected verifySignature(): boolean {
    return true;
  }
}

@Controller()
class ProbeController {
  @Post('echo')
  echo(@Body() body: unknown) {
    return { received: body };
  }

  @Get('slow')
  slow() {
    return new Promise<never>(() => undefined); // never answers: the timeout middleware must
  }

  @Get('unavailable')
  unavailable() {
    throw new ServiceUnavailableError(
      'database pool exhausted at 10.0.3.4:5432',
    );
  }

  @Post('hook')
  @UseGuards(UnconfiguredWebhookGuard)
  hook() {
    return { ok: true };
  }
}

const errorBody = (res: request.Response): ErrorResponseBody =>
  res.body as ErrorResponseBody;
const WIRE_KEYS = new Set(['code', 'message', 'details', 'traceId']);

describe('HTTP ⇄ Errors: failures produced before a controller runs', () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer() as Server);

  const boot = async (
    opts: { production?: boolean; bodyLimit?: number; requestMs?: number } = {},
  ) => {
    production = opts.production ?? false;
    cfg = httpConfig(opts);
    logger = makeLoggerStub();
    const moduleRef = await Test.createTestingModule({
      imports: [Layer0ProvidersStub, ErrorsModule],
      controllers: [ProbeController],
    }).compile();
    const nest = moduleRef.createNestApplication<NestExpressApplication>();
    configureHttpPlatform(nest); // exactly what main.ts does, before listen()/init()
    await nest.init();
    app = nest;
  };

  afterEach(async () => {
    await app?.close();
  });

  describe.each([
    ['development', false],
    ['production', true],
  ])('body-parser rejections (%s)', (_name, isProd) => {
    beforeEach(async () => boot({ production: isProd }));

    it('an oversized body becomes 413 PAYLOAD_TOO_LARGE in the §5 shape', async () => {
      const res = await http()
        .post('/echo')
        .send({ blob: 'x'.repeat(5000) })
        .expect(413);
      expect(errorBody(res).code).toBe('PAYLOAD_TOO_LARGE');
      expect(errorBody(res).message).toMatch(/too large/i);
      expect(Object.keys(errorBody(res)).every((k) => WIRE_KEYS.has(k))).toBe(
        true,
      );
    });

    it('an unsupported charset becomes 415 UNSUPPORTED_MEDIA_TYPE, not a 500', async () => {
      const res = await http()
        .post('/echo')
        .set('Content-Type', 'application/json; charset=utf-1000')
        .send('{"a":1}')
        .expect(415);
      expect(errorBody(res).code).toBe('UNSUPPORTED_MEDIA_TYPE');
    });

    it("malformed JSON becomes 400 VALIDATION_ERROR and the parser's own text never reaches the client", async () => {
      const res = await http()
        .post('/echo')
        .set('Content-Type', 'application/json')
        .send('{"a":')
        .expect(400);
      expect(errorBody(res).code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(res.body)).not.toMatch(
        /unexpected|position|token|json/i,
      );
    });

    it('a normal request is untouched by any of this', async () => {
      const res = await http().post('/echo').send({ a: 1 }).expect(201);
      expect(res.body).toEqual({ received: { a: 1 } });
    });
  });

  describe('request timeout', () => {
    beforeEach(async () => boot({ requestMs: 80 }));

    it('is wire-identical to what Errors produces for a ServiceUnavailableError (code, key set, no leaked detail)', async () => {
      const fromErrors = await http().get('/unavailable').expect(503);
      const fromTimeout = await http().get('/slow').expect(503);

      expect(errorBody(fromTimeout).code).toBe(errorBody(fromErrors).code);
      expect(errorBody(fromTimeout).code).toBe('SERVICE_UNAVAILABLE');
      expect(typeof errorBody(fromTimeout).message).toBe('string');
      expect(
        Object.keys(errorBody(fromTimeout)).every((k) => WIRE_KEYS.has(k)),
      ).toBe(true);
      // the same discipline as Errors: no internals in a 5xx body
      expect(JSON.stringify(fromTimeout.body)).not.toMatch(
        /\d+\.\d+\.\d+\.\d+|pool/i,
      );
    });

    it('tells well-behaved clients when to retry', async () => {
      const res = await http().get('/slow').expect(503);
      expect(res.headers['retry-after']).toBe('1');
    });

    it('is logged once through Logger (path only) rather than through Errors', async () => {
      await http().get('/slow?email=a@b.c').expect(503);
      const lines = logger.warn.mock.calls.filter(
        ([message]) => message === 'HTTP request timed out',
      );
      expect(lines).toHaveLength(1);
      expect(lines[0][1]).toMatchObject({ method: 'GET', path: '/slow' });
      expect(JSON.stringify(lines[0][1])).not.toContain('a@b.c');
    });
  });

  describe('webhook guard without a configured secret', () => {
    it('answers 503 SERVICE_UNAVAILABLE in development', async () => {
      await boot({ production: false });
      const res = await http().post('/hook').send({}).expect(503);
      expect(errorBody(res).code).toBe('SERVICE_UNAVAILABLE');
    });

    it('does not tell an anonymous caller that the secret is missing in production (fixed 5xx text)', async () => {
      await boot({ production: true });
      const res = await http().post('/hook').send({}).expect(503);
      expect(errorBody(res).code).toBe('SERVICE_UNAVAILABLE');
      expect(JSON.stringify(res.body)).not.toMatch(
        /secret|signing|configured/i,
      );
    });
  });
});
