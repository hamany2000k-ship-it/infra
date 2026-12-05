import {
  resetShutdownStateForTests,
  markDraining,
} from '../shutdown/shutdown-state.js';
import { createDrainMiddleware } from './drain.middleware.js';

function run(): { headers: Record<string, string>; nextCalls: number } {
  const headers: Record<string, string> = {};
  let nextCalls = 0;
  createDrainMiddleware()(
    {} as never,
    { setHeader: (k: string, v: string) => (headers[k] = v) } as never,
    () => {
      nextCalls += 1;
    },
  );
  return { headers, nextCalls };
}

describe('createDrainMiddleware()', () => {
  beforeEach(() => resetShutdownStateForTests());
  afterEach(() => resetShutdownStateForTests());

  it('is a pure pass-through while the process is healthy', () => {
    expect(run()).toEqual({ headers: {}, nextCalls: 1 });
  });

  it('adds Connection: close once shutdown has begun, and still calls next()', () => {
    markDraining();
    expect(run()).toEqual({ headers: { Connection: 'close' }, nextCalls: 1 });
  });
});
