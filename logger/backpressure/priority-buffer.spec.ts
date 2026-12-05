import { PriorityDropBuffer } from './priority-buffer.js';

describe('PriorityDropBuffer — basic capacity behavior (§22)', () => {
  it('accepts entries up to capacity with no eviction', () => {
    const b = new PriorityDropBuffer<string>(3);
    expect(b.enqueue('info', 'a')).toEqual({ accepted: true });
    expect(b.enqueue('info', 'b')).toEqual({ accepted: true });
    expect(b.enqueue('info', 'c')).toEqual({ accepted: true });
    expect(b.size).toBe(3);
  });

  it('dequeue returns entries in FIFO arrival order', () => {
    const b = new PriorityDropBuffer<string>(5);
    b.enqueue('info', 'a');
    b.enqueue('info', 'b');
    b.enqueue('info', 'c');
    expect(b.dequeue()?.item).toBe('a');
    expect(b.dequeue()?.item).toBe('b');
    expect(b.dequeue()?.item).toBe('c');
    expect(b.dequeue()).toBeUndefined();
  });

  it('rejects a non-positive or non-integer capacity', () => {
    expect(() => new PriorityDropBuffer(0)).toThrow(RangeError);
    expect(() => new PriorityDropBuffer(-1)).toThrow(RangeError);
    expect(() => new PriorityDropBuffer(1.5)).toThrow(RangeError);
  });
});

describe('PriorityDropBuffer — priority-aware eviction on overflow (§22)', () => {
  it('evicts the lowest-priority entry (TRACE) to make room for a higher-priority one (FATAL)', () => {
    const b = new PriorityDropBuffer<string>(2);
    b.enqueue('trace', 't1');
    b.enqueue('info', 'i1');
    const result = b.enqueue('fatal', 'f1');
    expect(result.accepted).toBe(true);
    expect(result.evicted).toEqual({ level: 'trace', item: 't1' });
    expect(b.size).toBe(2);
    expect(b.drain().map((e) => e.item)).toEqual(['i1', 'f1']);
  });

  it('drops the INCOMING entry itself when it is no more important than anything buffered', () => {
    const b = new PriorityDropBuffer<string>(2);
    b.enqueue('error', 'e1');
    b.enqueue('error', 'e2');
    const result = b.enqueue('trace', 't1'); // trace is lower priority than everything present
    expect(result.accepted).toBe(false);
    expect(result.evicted).toEqual({ level: 'trace', item: 't1' });
    expect(b.drain().map((e) => e.item)).toEqual(['e1', 'e2']); // buffer unchanged
  });

  it('a same-priority incoming entry is REJECTED, not swapped in — ties favor what already arrived (stable order)', () => {
    const b = new PriorityDropBuffer<string>(2);
    b.enqueue('info', 'i1');
    b.enqueue('info', 'i2');
    const result = b.enqueue('info', 'i3'); // same priority as everything buffered
    expect(result.accepted).toBe(false);
    expect(result.evicted).toEqual({ level: 'info', item: 'i3' });
    expect(b.drain().map((e) => e.item)).toEqual(['i1', 'i2']); // buffer unchanged
  });

  it('respects the full drop order across every tier: trace < debug < info < warn < error < fatal < audit', () => {
    const levels = [
      'audit',
      'fatal',
      'error',
      'warn',
      'info',
      'debug',
      'trace',
    ] as const;
    const b = new PriorityDropBuffer<string>(levels.length);
    for (const level of levels) b.enqueue(level, level);
    expect(b.size).toBe(7);
    // Push one more FATAL: must evict TRACE (the lowest present), not any other tier.
    expect(b.enqueue('fatal', 'fatal-2').evicted?.level).toBe('trace');
    // ... then DEBUG, INFO, WARN, ERROR in turn, as each lower tier runs out.
    expect(b.enqueue('fatal', 'fatal-3').evicted?.level).toBe('debug');
    expect(b.enqueue('fatal', 'fatal-4').evicted?.level).toBe('info');
    expect(b.enqueue('fatal', 'fatal-5').evicted?.level).toBe('warn');
    expect(b.enqueue('fatal', 'fatal-6').evicted?.level).toBe('error');
  });

  describe('AUDIT is the highest tier — a burst of errors can never evict it', () => {
    it('an incoming ERROR/FATAL cannot displace a queued audit record', () => {
      const b = new PriorityDropBuffer<string>(2);
      b.enqueue('audit', 'a1');
      b.enqueue('audit', 'a2');
      for (const level of ['error', 'fatal', 'warn'] as const) {
        const r = b.enqueue(level, `${level}-x`);
        expect(r.accepted).toBe(false);
        expect(r.evicted?.item).toBe(`${level}-x`);
      }
      expect(b.drain().map((e) => e.item)).toEqual(['a1', 'a2']);
    });

    it('an incoming audit record evicts the lowest-priority entry, even a fatal', () => {
      const b = new PriorityDropBuffer<string>(2);
      b.enqueue('fatal', 'f1');
      b.enqueue('fatal', 'f2');
      const r = b.enqueue('audit', 'a1');
      expect(r.accepted).toBe(true);
      expect(r.evicted?.item).toBe('f1'); // oldest of the lowest tier
      expect(b.drain().map((e) => e.item)).toEqual(['f2', 'a1']);
    });

    it('a buffer full of audit rejects the next audit record (capacity, not priority) and says so', () => {
      const b = new PriorityDropBuffer<string>(1);
      b.enqueue('audit', 'a1');
      const r = b.enqueue('audit', 'a2');
      expect(r).toEqual({
        accepted: false,
        evicted: { level: 'audit', item: 'a2' },
      });
    });
  });

  it('keeps global FIFO delivery across levels after evictions', () => {
    const b = new PriorityDropBuffer<string>(4);
    b.enqueue('info', 'i1');
    b.enqueue('error', 'e1');
    b.enqueue('info', 'i2');
    b.enqueue('warn', 'w1');
    expect(b.dequeue()?.item).toBe('i1');
    expect(b.dequeue()?.item).toBe('e1');
    expect(b.dequeue()?.item).toBe('i2');
    expect(b.dequeue()?.item).toBe('w1');
    expect(b.dequeue()).toBeUndefined();
    expect(b.size).toBe(0);
  });

  it('enqueue on a FULL buffer stays cheap (no O(n) scan/splice) — 200k overflowing writes', () => {
    const b = new PriorityDropBuffer<number>(1_000);
    const start = performance.now();
    for (let i = 0; i < 200_000; i++)
      b.enqueue(i % 2 === 0 ? 'info' : 'warn', i);
    // Generous bound: the old implementation needed ~13µs per enqueue (~2.6 s here).
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(b.size).toBe(1_000);
  });

  it('never throws on overflow — the whole point of a backpressure buffer', () => {
    const b = new PriorityDropBuffer<number>(1);
    expect(() => {
      for (let i = 0; i < 1000; i++) b.enqueue('trace', i);
    }).not.toThrow();
  });
});

describe('PriorityDropBuffer.drain()', () => {
  it('empties the buffer and returns everything in arrival order', () => {
    const b = new PriorityDropBuffer<string>(3);
    b.enqueue('info', 'a');
    b.enqueue('warn', 'b');
    const drained = b.drain();
    expect(drained.map((e) => e.item)).toEqual(['a', 'b']);
    expect(b.size).toBe(0);
  });
});
