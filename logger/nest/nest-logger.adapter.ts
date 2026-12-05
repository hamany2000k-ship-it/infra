/**
 * Nest `LoggerService` adapter — Logger spec §29. Used ONLY as `app.useLogger(toNestLogger(logger))`.
 *
 * Why an adapter and not "the logger implements LoggerService": Nest calls
 * `debug(message, 'Context')`, `warn(message, 'Context')`, `error(message, stack, 'Context')` —
 * positional string arguments that collide with `ILogger`'s own `(message, metadata)` /
 * `(message, error, metadata)` signatures. A logger that answers to both shapes mis-parses one of
 * them (a context string used to be spread character by character into `{0:'C',1:'t',…}`).
 * Keeping the Nest-shaped surface in its own class means `ILogger` stays strictly typed and every
 * Nest quirk is handled in exactly this file.
 *
 * Mapping (§29): log→info, verbose→trace, debug→debug, warn→warn, error→error, fatal→fatal.
 * The trailing string argument is Nest's "context" (a class name) and lands in `nestContext`.
 */
import type { LoggerService } from '@nestjs/common';
import type { ILogger, LogMetadata } from '../logger.port.js';

/** A real stack has at least one `at <frame>` LINE. Plain prose such as "failed at startup" — or a
 *  multi-line message — is not a stack. */
const STACK_FRAME_LINE = /(^|\n)\s*at\s+\S/;
export const looksLikeStack = (s: string): boolean =>
  s.includes('\n') && STACK_FRAME_LINE.test(s);

export class NestLoggerAdapter implements LoggerService {
  constructor(private readonly logger: ILogger) {}

  log(message: unknown, ...optionalParams: unknown[]): void {
    const { context, rest } = splitContext(optionalParams);
    this.logger.info(renderMessage(message), toMetadata(context, rest));
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    const { context, rest } = splitContext(optionalParams);
    this.logger.trace(renderMessage(message), toMetadata(context, rest));
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    const { context, rest } = splitContext(optionalParams);
    this.logger.debug(renderMessage(message), toMetadata(context, rest));
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    const { context, rest } = splitContext(optionalParams);
    this.logger.warn(renderMessage(message), toMetadata(context, rest));
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    const { context, rest } = splitContext(optionalParams);
    this.logger.fatal(
      renderMessage(message),
      message instanceof Error ? message : undefined,
      toMetadata(context, rest),
    );
  }

  /**
   * Nest's `Logger.error()` is called as `(message, context?)` OR `(message, stack?, context?)`
   * with no type distinction. The first extra string is a stack only when it LOOKS like one
   * (`looksLikeStack`); a single trailing string is always the context. A misclassified context
   * still becomes visible metadata — never dropped.
   */
  error(message: unknown, ...optionalParams: unknown[]): void {
    const { context, stack, rest } = splitErrorParams(optionalParams);
    const error =
      message instanceof Error
        ? message // keeps the real stack and `cause` chain
        : stack
          ? new StackOnlyError(stack)
          : undefined;
    this.logger.error(renderMessage(message), error, toMetadata(context, rest));
  }
}

export const toNestLogger = (logger: ILogger): LoggerService =>
  new NestLoggerAdapter(logger);

/** Nest hands over `unknown` messages: objects used to print as "[object Object]" and an
 *  `Error` lost its message. Strings pass through; everything else is rendered compactly. */
function renderMessage(message: unknown): string {
  if (typeof message === 'string') return message;
  if (message instanceof Error) return message.message;
  if (typeof message === 'object' && message !== null) {
    try {
      return JSON.stringify(message).slice(0, 2000);
    } catch {
      /* fall through */
    }
  }
  return String(message);
}

/** A synthetic Error whose `.stack` IS the string Nest handed us, so the normal serialization
 *  path (§13) still produces `{name,message,stack}`. */
class StackOnlyError extends Error {
  constructor(stack: string) {
    super(stack.split('\n')[0] ?? stack);
    this.name = 'NestError';
    this.stack = stack;
  }
}

/** Nest convention: the LAST string argument, when present, is the "context". */
function splitContext(optionalParams: unknown[]): {
  context?: string;
  rest: unknown[];
} {
  if (optionalParams.length === 0) return { rest: [] };
  const last = optionalParams[optionalParams.length - 1];
  if (typeof last === 'string')
    return { context: last, rest: optionalParams.slice(0, -1) };
  return { rest: optionalParams };
}

function splitErrorParams(optionalParams: unknown[]): {
  context?: string;
  stack?: string;
  rest: unknown[];
} {
  if (optionalParams.length === 0) return { rest: [] };
  const [first, ...others] = optionalParams;
  if (typeof first === 'string' && looksLikeStack(first)) {
    const { context, rest } = splitContext(others);
    return { stack: first, context, rest };
  }
  return splitContext(optionalParams);
}

function toMetadata(
  context: string | undefined,
  rest: unknown[],
): LogMetadata | undefined {
  if (context === undefined && rest.length === 0) return undefined;
  const out: LogMetadata = {};
  if (context !== undefined) out.nestContext = context;
  if (rest.length > 0) out.nestArgs = rest;
  return out;
}
