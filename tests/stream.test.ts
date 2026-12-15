import { describe, expect, it } from 'vitest';
import {
  RouteProgressError,
  TripStreamRegistry,
  type AbortSignalLike,
  type GpsFix,
  type TripUpdate,
} from '../src/index.js';
import { ORIGIN } from './helpers.js';

const fix = (timestampMs: number): GpsFix => ({ ...ORIGIN, timestampMs });

function frame(tripId: string, sessionEpoch: number, sequence: number | undefined, timestampMs = sequence ?? 0): TripUpdate {
  return sequence === undefined
    ? { tripId, sessionEpoch, timestampMs, data: fix(timestampMs) }
    : { tripId, sessionEpoch, sequence, timestampMs, data: fix(timestampMs) };
}

async function drain<T>(iterator: AsyncIterator<T>, count: number): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < count; i++) {
    const r = await iterator.next();
    if (r.done === true) break;
    out.push(r.value);
  }
  return out;
}

/** An abort signal that counts its listeners, to prove cleanup. */
function countingSignal(): { signal: AbortSignalLike; abort: () => void; listeners: () => number } {
  const listeners = new Set<() => void>();
  let aborted = false;
  return {
    signal: {
      get aborted() {
        return aborted;
      },
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
    },
    abort: () => {
      aborted = true;
      for (const l of [...listeners]) l();
    },
    listeners: () => listeners.size,
  };
}

describe('TripStreamRegistry delivery', () => {
  it('delivers frames to a for-await consumer and stops on break', async () => {
    const registry = new TripStreamRegistry();
    const epoch = registry.beginSession('trip-1');
    const sub = registry.subscribe('trip-1');
    for (let s = 1; s <= 3; s++) {
      expect(registry.publish(frame('trip-1', epoch, s))).toEqual({ accepted: true, deliveredTo: 1 });
    }
    const seen: number[] = [];
    for await (const update of sub) {
      seen.push(update.sequence ?? -1);
      if (seen.length === 3) break;
    }
    expect(seen).toEqual([1, 2, 3]);
    expect(sub.closed).toBe(true);
    expect(registry.getTripState('trip-1')?.subscriberCount).toBe(0);
  });

  it('resolves a pending next() when a frame arrives', async () => {
    const registry = new TripStreamRegistry();
    const sub = registry.subscribe('t');
    const pending = sub.next();
    registry.publish(frame('t', 1, 1));
    await expect(pending).resolves.toMatchObject({ done: false, value: { sequence: 1 } });
  });

  it('isolates trips from each other', async () => {
    const registry = new TripStreamRegistry();
    const a = registry.subscribe('a');
    const b = registry.subscribe('b');
    registry.publish(frame('a', 1, 1));
    registry.publish(frame('b', 1, 7));
    expect(a.bufferedCount).toBe(1);
    expect((await a.next()).value?.tripId).toBe('a');
    expect((await b.next()).value?.sequence).toBe(7);
  });

  it('replays the latest frame on request', async () => {
    const registry = new TripStreamRegistry();
    registry.publish(frame('t', 1, 1));
    registry.publish(frame('t', 1, 2));
    const sub = registry.subscribe('t', { replayLatest: true });
    expect((await sub.next()).value?.sequence).toBe(2);
    expect(registry.subscribe('t').bufferedCount).toBe(0);
  });
});

describe('session epochs', () => {
  it('drops frames from an older session after a reconnect', async () => {
    const registry = new TripStreamRegistry();
    const first = registry.beginSession('t');
    const sub = registry.subscribe('t');
    registry.publish(frame('t', first, 1));
    registry.publish(frame('t', first, 2));
    // Reconnect before the consumer read anything.
    const second = registry.beginSession('t');
    expect(second).toBe(first + 1);
    expect(registry.publish(frame('t', first, 3))).toEqual({ accepted: false, reason: 'stale_epoch' });
    // Sequence numbers restart with the new session.
    expect(registry.publish(frame('t', second, 1, 10))).toMatchObject({ accepted: true });
    const got = await drain(sub, 1);
    expect(got.map((u) => [u.sessionEpoch, u.sequence])).toEqual([[second, 1]]);
    expect(sub.bufferedCount).toBe(0);
  });

  it('advances automatically when a newer server epoch arrives', () => {
    const registry = new TripStreamRegistry();
    registry.publish(frame('t', 4, 10));
    expect(registry.publish(frame('t', 7, 1))).toMatchObject({ accepted: true });
    expect(registry.currentEpoch('t')).toBe(7);
    expect(registry.publish(frame('t', 4, 11))).toEqual({ accepted: false, reason: 'stale_epoch' });
  });
});

describe('de-duplication', () => {
  it('drops repeated and older sequence numbers', () => {
    const registry = new TripStreamRegistry();
    expect(registry.publish(frame('t', 1, 5)).accepted).toBe(true);
    expect(registry.publish(frame('t', 1, 5))).toEqual({ accepted: false, reason: 'duplicate' });
    expect(registry.publish(frame('t', 1, 4))).toEqual({ accepted: false, reason: 'duplicate' });
    expect(registry.publish(frame('t', 1, 6)).accepted).toBe(true);
    expect(registry.getTripState('t')).toMatchObject({ lastSequence: 6, sessionEpoch: 1 });
  });

  it('falls back to timestamps without sequence numbers', () => {
    const registry = new TripStreamRegistry();
    expect(registry.publish(frame('t', 1, undefined, 1000)).accepted).toBe(true);
    expect(registry.publish(frame('t', 1, undefined, 1000))).toEqual({ accepted: false, reason: 'duplicate' });
    expect(registry.publish(frame('t', 1, undefined, 999))).toEqual({ accepted: false, reason: 'duplicate' });
    expect(registry.publish(frame('t', 1, undefined, 1001)).accepted).toBe(true);
  });

  it('rejects malformed frames without throwing', () => {
    const registry = new TripStreamRegistry();
    const bad = [
      { tripId: '', sessionEpoch: 1, timestampMs: 0, data: fix(0) },
      { tripId: 't', sessionEpoch: -1, timestampMs: 0, data: fix(0) },
      { tripId: 't', sessionEpoch: 1.5, timestampMs: 0, data: fix(0) },
      { tripId: 't', sessionEpoch: 1, sequence: Number.NaN, timestampMs: 0, data: fix(0) },
      { tripId: 't', sessionEpoch: 1, timestampMs: Number.POSITIVE_INFINITY, data: fix(0) },
      null,
    ];
    for (const update of bad) {
      expect(registry.publish(update as unknown as TripUpdate)).toEqual({ accepted: false, reason: 'invalid' });
    }
  });
});

describe('backpressure', () => {
  it('keeps only the newest frames when the consumer stalls', async () => {
    const registry = new TripStreamRegistry();
    const sub = registry.subscribe('t', { maxBufferSize: 3 });
    for (let s = 1; s <= 10; s++) registry.publish(frame('t', 1, s));
    expect(sub.droppedCount).toBe(7);
    expect(sub.bufferedCount).toBe(3);
    const got = await drain(sub, 3);
    expect(got.map((u) => u.sequence)).toEqual([8, 9, 10]);
  });

  it('bounds memory under a long stall', () => {
    const registry = new TripStreamRegistry({ defaultMaxBufferSize: 16 });
    const sub = registry.subscribe('t');
    for (let s = 1; s <= 100_000; s++) registry.publish(frame('t', 1, s));
    expect(sub.bufferedCount).toBe(16);
    expect(sub.droppedCount).toBe(100_000 - 16);
  });

  it('validates buffer sizes', () => {
    expect(() => new TripStreamRegistry({ defaultMaxBufferSize: 0 })).toThrow(RouteProgressError);
    expect(() => new TripStreamRegistry().subscribe('t', { maxBufferSize: 1.5 })).toThrow(RouteProgressError);
    expect(() => new TripStreamRegistry().subscribe('')).toThrow(RouteProgressError);
  });
});

describe('cleanup', () => {
  it('abort ends a pending next() and removes the listener', async () => {
    const registry = new TripStreamRegistry();
    const control = countingSignal();
    const sub = registry.subscribe('t', { signal: control.signal });
    expect(control.listeners()).toBe(1);
    const pending = sub.next();
    control.abort();
    await expect(pending).resolves.toEqual({ done: true, value: undefined });
    expect(control.listeners()).toBe(0);
    expect(sub.closed).toBe(true);
    expect(registry.publish(frame('t', 1, 1))).toEqual({ accepted: true, deliveredTo: 0 });
  });

  it('works with a real AbortController', async () => {
    const registry = new TripStreamRegistry();
    const controller = new AbortController();
    const sub = registry.subscribe('t', { signal: controller.signal });
    registry.publish(frame('t', 1, 1));
    const consumed: number[] = [];
    const loop = (async () => {
      for await (const u of sub) {
        consumed.push(u.sequence ?? -1);
        if (consumed.length === 1) controller.abort();
      }
    })();
    await loop;
    expect(consumed).toEqual([1]);
    expect(sub.closed).toBe(true);
  });

  it('an already-aborted signal yields a finished iterator', async () => {
    const registry = new TripStreamRegistry();
    const control = countingSignal();
    control.abort();
    const sub = registry.subscribe('t', { signal: control.signal });
    expect(control.listeners()).toBe(0);
    await expect(sub.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it('return() is idempotent and releases everything', async () => {
    const registry = new TripStreamRegistry();
    const control = countingSignal();
    const sub = registry.subscribe('t', { signal: control.signal });
    registry.publish(frame('t', 1, 1));
    const pending = [sub.next(), sub.next()];
    await expect(sub.return()).resolves.toEqual({ done: true, value: undefined });
    await expect(sub.return()).resolves.toEqual({ done: true, value: undefined });
    const [first, second] = await Promise.all(pending);
    expect(first).toMatchObject({ done: false, value: { sequence: 1 } });
    expect(second).toEqual({ done: true, value: undefined });
    expect(control.listeners()).toBe(0);
    expect(registry.getTripState('t')?.subscriberCount).toBe(0);
    await expect(sub.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it('endTrip drains buffered frames, then finishes and rejects late frames', async () => {
    const registry = new TripStreamRegistry();
    const sub = registry.subscribe('t');
    registry.publish(frame('t', 1, 1));
    registry.publish(frame('t', 1, 2));
    registry.endTrip('t');
    const got: number[] = [];
    for await (const u of sub) got.push(u.sequence ?? -1);
    expect(got).toEqual([1, 2]);
    expect(registry.publish(frame('t', 1, 3))).toEqual({ accepted: false, reason: 'trip_closed' });
    expect(registry.publish(frame('t', 9, 1))).toEqual({ accepted: false, reason: 'trip_closed' });
    await expect(registry.subscribe('t').next()).resolves.toMatchObject({ done: true });

    const reopened = registry.beginSession('t');
    expect(reopened).toBe(2);
    expect(registry.publish(frame('t', reopened, 1)).accepted).toBe(true);
  });

  it('endTrip finishes a consumer waiting on next()', async () => {
    const registry = new TripStreamRegistry();
    const sub = registry.subscribe('t');
    const pending = sub.next();
    registry.endTrip('t');
    await expect(pending).resolves.toEqual({ done: true, value: undefined });
  });

  it('forgets the oldest ended trips beyond maxClosedTrips', () => {
    const registry = new TripStreamRegistry({ maxClosedTrips: 2 });
    for (const id of ['a', 'b', 'c']) {
      registry.publish(frame(id, 1, 1));
      registry.endTrip(id);
    }
    expect(registry.getTripState('a')).toBeUndefined();
    expect(registry.getTripState('b')?.closed).toBe(true);
    registry.deleteTrip('c');
    expect(registry.getTripState('c')).toBeUndefined();
  });

  it('close() ends every subscriber and rejects further work', async () => {
    const registry = new TripStreamRegistry();
    const a = registry.subscribe('a');
    const b = registry.subscribe('b');
    const pending = a.next();
    registry.close();
    registry.close();
    await expect(pending).resolves.toMatchObject({ done: true });
    await expect(b.next()).resolves.toMatchObject({ done: true });
    expect(registry.publish(frame('a', 1, 1))).toEqual({ accepted: false, reason: 'registry_closed' });
    await expect(registry.subscribe('a').next()).resolves.toMatchObject({ done: true });
    expect(() => registry.beginSession('a')).toThrow(RouteProgressError);
  });
});
