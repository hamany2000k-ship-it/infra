/**
 * Priority-aware bounded buffer — Logger spec §22. A plain FIFO drop policy risks
 * dropping a FATAL while a buffer full of TRACE lines sits ahead of it; this
 * buffer instead evicts the LOWEST-priority entry currently held, regardless of
 * its position, whenever a new entry would exceed capacity.
 *
 * ── AUDIT is the highest tier ────────────────────────────────────────────────
 * §22's table has six tiers and does not mention AUDIT. It was first placed at
 * WARN's tier (SPEC-ERRATA E-L4), which meant a burst of errors during a sink
 * outage could EVICT queued audit records (executed: 3 of 3 audit lines lost
 * with the buffer full of warns). An audit record is a compliance artifact, so
 * it now outranks even FATAL: nothing but another audit record can displace it.
 * (A buffer full of audit records still rejects the next one — that is a
 * capacity problem, reported as a `buffer_overflow` drop; the durable fix for a
 * sustained sink outage is a dedicated audit sink, not a bigger queue.)
 *
 * ── Complexity ───────────────────────────────────────────────────────────────
 * One FIFO queue per level. Enqueue, evict and dequeue are O(levels) = O(1);
 * the previous single array did an O(n) scan plus an O(n) `splice`/`shift` on
 * every enqueue once full — burning the most CPU exactly when load is highest.
 *
 * Delivery order for surviving entries stays FIFO (oldest arrival first) across
 * ALL levels — priority only decides what gets EVICTED on overflow, never the
 * order a transport drains the buffer in.
 */
import type { LogLevel } from '../logger.port.js';

/** Lower number = evicted first. */
const PRIORITY: Record<LogLevel, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  fatal: 5,
  audit: 6,
};
const LEVELS_BY_PRIORITY = (Object.keys(PRIORITY) as LogLevel[]).sort(
  (a, b) => PRIORITY[a] - PRIORITY[b],
);

export interface BufferedEntry<T> {
  level: LogLevel;
  item: T;
}

export interface EnqueueResult<T> {
  accepted: boolean;
  /** The entry that was evicted to make room, if any — the caller uses this to
   *  attribute a `buffer_overflow` drop to the right level for metrics (§26). */
  evicted?: BufferedEntry<T>;
}

interface Slot<T> {
  seq: number;
  level: LogLevel;
  item: T;
}

/** A head-indexed FIFO: `shift()` on a large array is O(n); this is O(1). */
class Fifo<T> {
  private items: Slot<T>[] = [];
  private head = 0;

  get length(): number {
    return this.items.length - this.head;
  }
  peek(): Slot<T> | undefined {
    return this.items[this.head];
  }
  push(slot: Slot<T>): void {
    this.items.push(slot);
  }
  shift(): Slot<T> | undefined {
    const slot = this.items[this.head];
    if (slot === undefined) return undefined;
    this.items[this.head] = undefined as never; // release the reference
    this.head += 1;
    // Compact occasionally so the backing array does not grow without bound.
    if (this.head > 1024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return slot;
  }
  takeAll(): Slot<T>[] {
    const all = this.items.slice(this.head);
    this.items = [];
    this.head = 0;
    return all;
  }
}

export class PriorityDropBuffer<T> {
  private readonly queues = new Map<LogLevel, Fifo<T>>(
    LEVELS_BY_PRIORITY.map((level) => [level, new Fifo<T>()]),
  );
  private count = 0;
  private seq = 0;

  constructor(private readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1)
      throw new RangeError('capacity must be a positive integer');
  }

  get size(): number {
    return this.count;
  }

  /** Never throws, never blocks — the whole point of a backpressure buffer (§22, §35).
   *  Tie-break: when the incoming entry's priority EQUALS the lowest priority already
   *  buffered, the incoming one loses — ties favor whatever arrived first, a stable
   *  rule rather than always preferring the newest entry of a tier. */
  enqueue(level: LogLevel, item: T): EnqueueResult<T> {
    if (this.count < this.capacity) {
      this.push(level, item);
      return { accepted: true };
    }

    const lowest = this.lowestNonEmptyLevel();
    if (lowest === undefined || PRIORITY[level] <= PRIORITY[lowest]) {
      // The incoming entry is no more important than anything already buffered —
      // it is the one that gets dropped, not a space made for it.
      return { accepted: false, evicted: { level, item } };
    }

    // Evict the OLDEST entry of the lowest tier.
    const victim = this.queues.get(lowest)!.shift()!;
    this.count -= 1;
    this.push(level, item);
    return {
      accepted: true,
      evicted: { level: victim.level, item: victim.item },
    };
  }

  /** Oldest entry across all levels (global FIFO). */
  dequeue(): BufferedEntry<T> | undefined {
    let best: Fifo<T> | undefined;
    let bestSeq = Number.POSITIVE_INFINITY;
    for (const queue of this.queues.values()) {
      const head = queue.peek();
      if (head !== undefined && head.seq < bestSeq) {
        best = queue;
        bestSeq = head.seq;
      }
    }
    const slot = best?.shift();
    if (slot === undefined) return undefined;
    this.count -= 1;
    return { level: slot.level, item: slot.item };
  }

  drain(): BufferedEntry<T>[] {
    const all: Slot<T>[] = [];
    for (const queue of this.queues.values()) all.push(...queue.takeAll());
    this.count = 0;
    return all
      .sort((a, b) => a.seq - b.seq)
      .map(({ level, item }) => ({ level, item }));
  }

  private push(level: LogLevel, item: T): void {
    this.queues.get(level)!.push({ seq: this.seq++, level, item });
    this.count += 1;
  }

  private lowestNonEmptyLevel(): LogLevel | undefined {
    for (const level of LEVELS_BY_PRIORITY) {
      if (this.queues.get(level)!.length > 0) return level;
    }
    return undefined;
  }
}
