/**
 * `WsExceptionFilter` — Errors spec §9. A separate class from
 * `GlobalExceptionFilter`, not one filter branching on `host.getType()`,
 * because HTTP and WebSocket are genuinely different response mechanics
 * (`res.status().json()` vs. a socket `emit`) — both share the exact same
 * `ERROR_MAPPER` (§7), so the mapping decision itself is authored once, and the
 * exact same reporter (`error-reporter.ts`): one log policy, one counting path, one log budget.
 *
 * Applied per-gateway via `@UseFilters(WsExceptionFilter)` (§17). Do not rely on `APP_FILTER` for gateways:
 * Nest 12 forwards `APP_PIPE` / `APP_GUARD` / `APP_INTERCEPTOR` to them, but exception filters are resolved without the
 * application's global enhancers, so `GlobalExceptionFilter` never sees a gateway error (verified end to end by
 * `ws-exception.filter.integration.spec.ts`). It is therefore exported and applied explicitly.
 *
 * HOW THE CLIENT IS ANSWERED — the wire body is always the identical `ErrorResponseBody` (§5):
 *   - the client sent an ACK callback (`socket.emit('evt', data, (res) => …)` / `emitWithAck`) → the error goes to
 *     that callback as `{ error: body }`. Before this, an acknowledged message that failed was never answered: the
 *     client's promise hung until its own timeout, while the error went to an event it was not waiting on.
 *     `{ error }` is the discriminator, because a successful ack carries the handler's own return value;
 *   - otherwise → `client.emit('error', body)` (Socket.IO), or `client.send({ event: 'error', data: body })` for a
 *     native `ws` socket — the `{ event, data }` envelope Nest's own `WsAdapter` uses.
 * One delivery, never both: a client that handles the ack must not also get a second copy on the event.
 *
 * A gateway's deliberate `throw new WsException('…')` is mapped like a `BadRequestException` (400, see the mapper),
 * not treated as an unknown bug.
 */
import {
  Catch,
  Inject,
  Injectable,
  Optional,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { ILogger } from '../../logger/index.js';
import { LOGGER_SERVICE } from '../../logger/index.js';
import type { ErrorResponseBody } from '../domain/error-response.port.js';
import {
  ERROR_MAPPER,
  ERROR_REPORTER,
  ERRORS_METRICS_COLLECTOR,
} from '../errors.tokens.js';
import type { ErrorMapper } from '../mapping/error-mapper.port.js';
import type { ErrorsMetricsCollector } from '../metrics/errors.metrics.js';
import { ErrorReporter } from './error-reporter.js';

/** The event a failed, un-acknowledged message is reported on. */
const ERROR_EVENT = 'error';

interface MinimalWsClient {
  emit?(event: string, payload: unknown): unknown;
  /** Present (with a numeric `readyState`) on a native `ws` socket, whose `emit` only dispatches locally. */
  send?(data: string): unknown;
  readyState?: unknown;
}

type AckCallback = (response: unknown) => unknown;

/** Nest's socket.io adapter invokes a handler as `(client, data, ack, pattern)`; `ack` is a function only when the client asked for one. */
function ackOf(host: ArgumentsHost): AckCallback | undefined {
  const args: unknown =
    typeof host.getArgs === 'function' ? host.getArgs() : undefined;
  if (!Array.isArray(args)) return undefined;
  const candidate: unknown = args[2];
  return typeof candidate === 'function'
    ? (candidate as AckCallback)
    : undefined;
}

const isNativeWebSocket = (client: MinimalWsClient): boolean =>
  typeof client.readyState === 'number' && typeof client.send === 'function';

@Catch()
@Injectable()
export class WsExceptionFilter implements ExceptionFilter {
  private readonly reporter: ErrorReporter;

  constructor(
    @Inject(ERROR_MAPPER) private readonly mapper: ErrorMapper,
    @Inject(LOGGER_SERVICE) logger: ILogger,
    @Inject(ERRORS_METRICS_COLLECTOR) metrics: ErrorsMetricsCollector,
    /** The application's shared reporter — see `GlobalExceptionFilter`. */
    @Optional() @Inject(ERROR_REPORTER) reporter?: ErrorReporter,
  ) {
    this.reporter = reporter ?? new ErrorReporter(logger, metrics);
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const mapped = this.mapper.mapToErrorResponse(exception); // same mapper as HTTP (§7)
    this.reporter.report(exception, mapped, 'ws'); // same reporter as HTTP: one log policy, one counting path
    try {
      this.deliver(host, mapped.body);
    } catch {
      /* a disconnected/invalid client must not turn error reporting into a second error */
    }
  }

  private deliver(host: ArgumentsHost, body: ErrorResponseBody): void {
    const ack = ackOf(host);
    if (ack !== undefined) {
      ack({ error: body });
      return;
    }
    const client = host.switchToWs().getClient<MinimalWsClient | undefined>();
    if (client === undefined || client === null) return;
    if (isNativeWebSocket(client))
      client.send?.(JSON.stringify({ event: ERROR_EVENT, data: body }));
    else client.emit?.(ERROR_EVENT, body);
  }
}
