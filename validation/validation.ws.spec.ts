/**
 * WebSocket gateways × Validation — probed with a REAL socket.io client against the installed Nest (E-V1, re-verified).
 *
 * The original finding (Nest 11.2.7): `APP_PIPE` never reached a gateway, so each gateway had to opt in with
 * `@UsePipes(ZodValidationPipe)`. Nest 12 builds the WebSocket context with `new PipesContextCreator(container, config)` (the
 * application config is now passed — see `@nestjs/websockets/socket-module.js`), so the global pipe DOES reach `@MessageBody()`.
 * These tests pin that behaviour on the real transport, so a Nest upgrade that changes it turns this file red instead of
 * silently turning validation off (or on, twice) for every gateway.
 */
import { UsePipes, type INestApplication, type Type } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { Test } from '@nestjs/testing';
import {
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import { io, type Socket } from 'socket.io-client';
import { z } from 'zod';
import {
  assertRouteInputsValidated,
  createZodDto,
  findUnboundedRouteSchemas,
  findUnvalidatedRouteInputs,
  ValidationModule,
  ZodValidationPipe,
} from './index.js';

class EchoDto extends createZodDto(
  z.object({ text: z.string().max(20), n: z.number().default(7) }),
) {}
/** `.transform()` makes a second parse of the OUTPUT fail — the double-parse detector (the output `n` is a number, the input a string). */
class TransformDto extends createZodDto(
  z.object({ n: z.string().regex(/^\d+$/).max(5).transform(Number) }),
) {}
class UnboundedDto extends createZodDto(
  z.object({ tags: z.array(z.string().max(5)) }),
) {}
interface Loose {
  text: string;
}

const handled = vi.fn();

@WebSocketGateway({ namespace: 'plain' })
class PlainGateway {
  @SubscribeMessage('echo') echo(@MessageBody() dto: EchoDto) {
    handled(dto);
    return { event: 'echoed', data: dto };
  }
  @SubscribeMessage('transform') transform(@MessageBody() dto: TransformDto) {
    handled(dto);
    return { event: 'transformed', data: dto };
  }
}

@UsePipes(ZodValidationPipe) // the old opt-in: must stay harmless
@WebSocketGateway({ namespace: 'piped' })
class PipedGateway {
  @SubscribeMessage('echo') echo(@MessageBody() dto: EchoDto) {
    handled(dto);
    return { event: 'echoed', data: dto };
  }
  @SubscribeMessage('transform') transform(@MessageBody() dto: TransformDto) {
    handled(dto);
    return { event: 'transformed', data: dto };
  }
}

@WebSocketGateway({ namespace: 'unbounded' })
class UnboundedGateway {
  @SubscribeMessage('echo') echo(@MessageBody() dto: UnboundedDto) {
    return { event: 'echoed', data: dto };
  }
}

@WebSocketGateway({ namespace: 'loose' })
class LooseGateway {
  @SubscribeMessage('echo') echo(@MessageBody() body: Loose) {
    handled(body);
    return { event: 'echoed', data: body };
  }
}

async function boot(
  imports: Type[],
  gateways: Type[],
): Promise<{ app: INestApplication; url: string }> {
  const app = (
    await Test.createTestingModule({ imports, providers: gateways }).compile()
  ).createNestApplication();
  app.useLogger(false);
  app.useWebSocketAdapter(new IoAdapter(app));
  await app.listen(0, '127.0.0.1');
  return { app, url: await app.getUrl() };
}

const open: Socket[] = [];
const connect = (url: string, namespace: string): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const socket = io(`${url}/${namespace}`, {
      transports: ['websocket'],
      forceNew: true,
    });
    open.push(socket);
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });

type Outcome = { reply: unknown } | { exception: unknown };
/** Sends one message and resolves with the first thing the server sends back: the handler's reply event, or Nest's `exception`. */
const send = (
  socket: Socket,
  event: string,
  replyEvent: string,
  payload: unknown,
): Promise<Outcome> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no reply to '${event}' within 2s`)),
      2000,
    );
    socket.once('exception', (exception: unknown) => {
      clearTimeout(timer);
      resolve({ exception });
    });
    socket.once(replyEvent, (reply: unknown) => {
      clearTimeout(timer);
      resolve({ reply });
    });
    socket.emit(event, payload);
  });

afterEach(() => {
  for (const s of open.splice(0)) s.close();
  handled.mockClear();
});

describe('APP_PIPE (ValidationModule) reaches WebSocket gateways on the installed Nest', () => {
  let app: INestApplication;
  let url: string;
  beforeAll(
    async () =>
      ({ app, url } = await boot(
        [ValidationModule],
        [PlainGateway, PipedGateway, LooseGateway, UnboundedGateway],
      )),
  );
  afterAll(async () => {
    await app.close();
  });

  it.each(['plain', 'piped'])(
    '/%s — a valid payload arrives PARSED: the schema default is applied',
    async (ns) => {
      const outcome = await send(await connect(url, ns), 'echo', 'echoed', {
        text: 'hi',
      });
      expect(outcome).toEqual({ reply: { text: 'hi', n: 7 } });
      expect(handled).toHaveBeenCalledWith({ text: 'hi', n: 7 });
    },
  );

  it.each(['plain', 'piped'])(
    '/%s — an INVALID payload never reaches the handler',
    async (ns) => {
      const outcome = await send(await connect(url, ns), 'echo', 'echoed', {
        text: 5,
      });
      expect(outcome).toHaveProperty('exception');
      expect(handled).not.toHaveBeenCalled();
    },
  );

  it.each(['plain', 'piped'])(
    '/%s — an over-long string is rejected, a transform schema transforms ONCE (no double parse with @UsePipes)',
    async (ns) => {
      expect(
        await send(await connect(url, ns), 'echo', 'echoed', {
          text: 'x'.repeat(21),
        }),
      ).toHaveProperty('exception');
      expect(handled).not.toHaveBeenCalled();
      const outcome = await send(
        await connect(url, ns),
        'transform',
        'transformed',
        { n: '42' },
      );
      expect(outcome).toEqual({ reply: { n: 42 } }); // a second parse of `{ n: 42 }` would be a ZodError → an exception, not a reply
    },
  );

  it('/loose — a handler typed with an interface is NOT validated (the pipe validates only createZodDto() classes): the audit exists for this', async () => {
    const outcome = await send(await connect(url, 'loose'), 'echo', 'echoed', {
      text: 5,
      extra: 'kept',
    });
    expect(outcome).toEqual({ reply: { text: 5, extra: 'kept' } });
  });

  it('the route audit SEES the gateways: only the interface-typed @MessageBody() is a finding, reported as source `message`', () => {
    expect(findUnvalidatedRouteInputs(app)).toEqual([
      {
        controller: 'LooseGateway',
        handler: 'echo',
        index: 0,
        source: 'message',
        declaredType: 'Object',
      },
    ]);
    expect(() => assertRouteInputsValidated(app)).toThrow(
      /LooseGateway\.echo\(\) parameter #0 @MessageBody\(\) is typed Object/,
    );
  });

  it('the schema audit SEES the gateways: an unbounded DTO used by a gateway is reported, with the gateway handler as its route', () => {
    expect(
      findUnboundedRouteSchemas(app).map((f) => ({
        dto: f.dto,
        path: f.path,
        rule: f.rule,
        routes: f.routes,
      })),
    ).toEqual([
      {
        dto: 'UnboundedDto',
        path: 'tags',
        rule: 'unbounded-array',
        routes: ['UnboundedGateway.echo'],
      },
    ]);
  });
});

describe('without ValidationModule nothing validates a gateway payload — and the audit says so', () => {
  let app: INestApplication;
  let url: string;
  beforeAll(async () => ({ app, url } = await boot([], [PlainGateway])));
  afterAll(async () => {
    await app.close();
  });

  it('an invalid payload reaches the handler, unparsed', async () => {
    const outcome = await send(await connect(url, 'plain'), 'echo', 'echoed', {
      text: 5,
    });
    expect(outcome).toEqual({ reply: { text: 5 } });
    expect(handled).toHaveBeenCalledWith({ text: 5 });
  });

  it('assertRouteInputsValidated fails: no ZodValidationPipe is registered', () => {
    expect(() => assertRouteInputsValidated(app)).toThrow(
      /No ZodValidationPipe is registered/,
    );
  });
});
