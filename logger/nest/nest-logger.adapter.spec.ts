import { vi } from 'vitest';
import type { ILogger } from '../logger.port.js';
import { looksLikeStack, toNestLogger } from './nest-logger.adapter.js';

function recorder() {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    audit: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  } satisfies Record<keyof ILogger, unknown>;
  return { logger, nest: toNestLogger(logger as unknown as ILogger) };
}

describe('NestLoggerAdapter — level mapping (§29)', () => {
  it.each([
    ['log', 'info'],
    ['verbose', 'trace'],
    ['debug', 'debug'],
    ['warn', 'warn'],
  ] as const)(
    '%s() → %s() with the trailing string as nestContext',
    (method, target) => {
      const { logger, nest } = recorder();
      nest[method]?.('starting up', 'AppModule');
      expect(logger[target]).toHaveBeenCalledWith('starting up', {
        nestContext: 'AppModule',
      });
    },
  );

  it('a context string is NEVER spread into character-indexed keys (the old debug(msg, "Ctx") bug)', () => {
    const { logger, nest } = recorder();
    nest.debug?.('hello', 'RouterExplorer');
    const metadata = logger.debug.mock.calls[0][1] as Record<string, unknown>;
    expect(Object.keys(metadata)).toEqual(['nestContext']);
  });

  it('no extra params → no metadata at all', () => {
    const { logger, nest } = recorder();
    nest.log('plain');
    expect(logger.info).toHaveBeenCalledWith('plain', undefined);
  });

  it('non-string extra args are kept losslessly under nestArgs', () => {
    const { logger, nest } = recorder();
    nest.log('with args', { a: 1 }, 'Ctx');
    expect(logger.info).toHaveBeenCalledWith('with args', {
      nestContext: 'Ctx',
      nestArgs: [{ a: 1 }],
    });
  });

  it('fatal() maps to fatal() and carries an Error message through', () => {
    const { logger, nest } = recorder();
    const err = new Error('out of memory');
    nest.fatal?.(err, 'Bootstrap');
    expect(logger.fatal).toHaveBeenCalledWith('out of memory', err, {
      nestContext: 'Bootstrap',
    });
  });
});

describe('NestLoggerAdapter — error() ambiguity (§29)', () => {
  it('a single trailing string is the context, not a stack', () => {
    const { logger, nest } = recorder();
    nest.error('failed', 'AppModule');
    expect(logger.error).toHaveBeenCalledWith('failed', undefined, {
      nestContext: 'AppModule',
    });
  });

  it('a first extra argument that looks like a stack becomes the error; the last string is the context', () => {
    const { logger, nest } = recorder();
    nest.error(
      'failed',
      'Error: failed\n    at Function.foo (/app.js:1:1)',
      'AppModule',
    );
    const [message, error, metadata] = logger.error.mock.calls[0] as [
      string,
      Error,
      unknown,
    ];
    expect(message).toBe('failed');
    expect(error.name).toBe('NestError');
    expect(error.stack).toContain('at Function.foo');
    expect(metadata).toEqual({ nestContext: 'AppModule' });
  });

  it('error(Error) keeps the real Error (stack and cause chain)', () => {
    const { logger, nest } = recorder();
    const err = new Error('careful', { cause: new Error('root') });
    nest.error(err, 'ExceptionsHandler');
    const [message, error] = logger.error.mock.calls[0] as [string, Error];
    expect(message).toBe('careful');
    expect(error).toBe(err);
  });

  it('no optional params at all just logs the message', () => {
    const { logger, nest } = recorder();
    nest.error('failed alone');
    expect(logger.error).toHaveBeenCalledWith(
      'failed alone',
      undefined,
      undefined,
    );
  });

  it('prose containing "at" is NOT mistaken for a stack (review: looksLikeStack false positives)', () => {
    const { logger, nest } = recorder();
    nest.error('failed', 'failed at startup', 'Ctx');
    const [, error, metadata] = logger.error.mock.calls[0];
    expect(error).toBeUndefined();
    expect(metadata).toEqual({
      nestContext: 'Ctx',
      nestArgs: ['failed at startup'],
    });
  });

  it('looksLikeStack needs a newline AND an "at <frame>" line', () => {
    expect(looksLikeStack('Error: x\n    at foo (a.js:1:1)')).toBe(true);
    expect(looksLikeStack('Error: x\n    at async Promise.all (index 0)')).toBe(
      true,
    );
    expect(looksLikeStack('failed at startup')).toBe(false);
    expect(looksLikeStack('line one\nline two')).toBe(false);
    expect(looksLikeStack('Error: no frames')).toBe(false);
  });
});

describe('NestLoggerAdapter — message rendering (L-14)', () => {
  it('objects and Errors are rendered, not "[object Object]"', () => {
    const { logger, nest } = recorder();
    nest.log({ a: 1 });
    nest.warn(new Error('careful'));
    expect(logger.info.mock.calls[0][0]).toBe('{"a":1}');
    expect(logger.warn.mock.calls[0][0]).toBe('careful');
  });

  it('a circular object does not throw', () => {
    const { nest } = recorder();
    const o: Record<string, unknown> = {};
    o.self = o;
    expect(() => nest.log(o)).not.toThrow();
  });
});
