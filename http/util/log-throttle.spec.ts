import { createLogThrottle } from './log-throttle.js';

const make = (max = 3, windowMs = 1000) => {
  let t = 10_000;
  const throttle = createLogThrottle({
    maxPerWindow: max,
    windowMs,
    now: () => t,
  });
  return { throttle, advance: (ms: number) => (t += ms) };
};

describe('createLogThrottle()', () => {
  it('allows up to maxPerWindow lines and swallows the rest of the window', () => {
    const { throttle } = make(3);
    expect([1, 2, 3, 4, 5].map(() => throttle.next().allow)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });

  it('the first line after a burst reports how many were swallowed, once', () => {
    const { throttle, advance } = make(2);
    throttle.next();
    throttle.next();
    throttle.next(); // swallowed
    throttle.next(); // swallowed
    throttle.next(); // swallowed
    advance(1000);
    expect(throttle.next()).toEqual({
      allow: true,
      suppressedSincePrevious: 3,
    });
    expect(throttle.next()).toEqual({
      allow: true,
      suppressedSincePrevious: 0,
    });
  });

  it('reports nothing when nothing was swallowed', () => {
    const { throttle, advance } = make(5);
    throttle.next();
    advance(5000);
    expect(throttle.next()).toEqual({
      allow: true,
      suppressedSincePrevious: 0,
    });
  });

  it('opens a fresh window after windowMs', () => {
    const { throttle, advance } = make(1, 1000);
    expect(throttle.next().allow).toBe(true);
    expect(throttle.next().allow).toBe(false);
    advance(999);
    expect(throttle.next().allow).toBe(false);
    advance(1);
    expect(throttle.next().allow).toBe(true);
  });

  it('a flood is bounded: 10 000 events in one window write exactly maxPerWindow lines', () => {
    const { throttle } = make(20);
    let written = 0;
    for (let i = 0; i < 10_000; i++) if (throttle.next().allow) written++;
    expect(written).toBe(20);
  });
});
