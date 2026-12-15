// Regression tests for the adversarial audit findings (C1–C3, M1–M8, m1–m3).
import { describe, expect, it } from 'vitest';
import {
  EARTH_RADIUS_METERS,
  HeadingSmoother,
  RouteProgressError,
  RouteProgressTracker,
  TripStreamRegistry,
  bearingDeg,
  buildOfflineFallbackPath,
  distanceMeters,
  interpolateAlong,
  nearestOnPath,
  normalizeBearing,
  pathLengthMeters,
  preparePath,
  shortestBearingDelta,
  splitPathAtDistance,
  splitPathAtPoint,
  type AbortSignalLike,
  type FixResult,
  type GpsFix,
  type LatLon,
  type ProgressUpdate,
  type TripUpdate,
} from '../src/index.js';
import { ORIGIN, offset, seededRandom } from './helpers.js';

const fix = (timestampMs: number): GpsFix => ({ ...ORIGIN, timestampMs });

function frame(tripId: string, sessionEpoch: number, sequence: number): TripUpdate {
  return { tripId, sessionEpoch, sequence, timestampMs: sequence, data: fix(sequence) };
}

function accepted(result: FixResult): ProgressUpdate {
  if (!result.accepted) throw new Error(`fix rejected: ${result.reason}`);
  return result;
}

function countingSignal(): { signal: AbortSignalLike; listeners: () => number } {
  const listeners = new Set<() => void>();
  return {
    signal: {
      aborted: false,
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
    },
    listeners: () => listeners.size,
  };
}

describe('C1: epochs stay monotonic after tombstone eviction', () => {
  it('never re-issues an evicted trip epoch, so stale frames stay fenced', async () => {
    const registry = new TripStreamRegistry(); // maxClosedTrips: 1024
    const e1 = registry.beginSession('A');
    expect(registry.publish(frame('A', e1, 1)).accepted).toBe(true);
    registry.endTrip('A');
    for (let i = 0; i < 1100; i++) {
      const id = `other-${String(i)}`;
      registry.beginSession(id);
      registry.endTrip(id);
    }
    expect(registry.getTripState('A')).toBeUndefined(); // tombstone evicted

    const e2 = registry.beginSession('A');
    expect(e2).toBeGreaterThan(e1);
    const sub = registry.subscribe('A');
    expect(registry.publish(frame('A', e1, 999))).toEqual({ accepted: false, reason: 'stale_epoch' });
    expect(registry.publish(frame('A', e2, 1))).toEqual({ accepted: true, deliveredTo: 1 });
    const got = await sub.next();
    expect(got.value).toMatchObject({ sessionEpoch: e2, sequence: 1 });
    expect(sub.bufferedCount).toBe(0);
  });

  it('issues epochs above any server epoch seen on any trip', () => {
    const registry = new TripStreamRegistry();
    registry.publish(frame('x', 500, 1));
    expect(registry.beginSession('y')).toBe(501);
    registry.deleteTrip('x');
    expect(registry.beginSession('x')).toBe(502);
  });
});

describe('Round 2: forgotten trips stay fenced before beginSession', () => {
  function forgetA(): { registry: TripStreamRegistry; e1: number } {
    const registry = new TripStreamRegistry(); // maxClosedTrips: 1024
    const e1 = registry.beginSession('A');
    expect(registry.publish(frame('A', e1, 1)).accepted).toBe(true);
    registry.endTrip('A');
    for (let i = 0; i < 1200; i++) {
      const id = `other-${String(i)}`;
      registry.beginSession(id);
      registry.endTrip(id);
    }
    expect(registry.getTripState('A')).toBeUndefined(); // tombstone evicted
    return { registry, e1 };
  }

  it('rejects an old frame of an evicted trip and never replays it', async () => {
    const { registry, e1 } = forgetA();
    expect(registry.publish(frame('A', e1, 2))).toEqual({ accepted: false, reason: 'stale_epoch' });
    expect(registry.getTripState('A')).toBeUndefined();
    const sub = registry.subscribe('A', { replayLatest: true });
    expect(sub.bufferedCount).toBe(0);
    // A subscription-only entry does not open the fence either.
    expect(registry.publish(frame('A', e1, 3))).toEqual({ accepted: false, reason: 'stale_epoch' });
    expect(sub.bufferedCount).toBe(0);
    const late = registry.subscribe('A', { replayLatest: true });
    expect(late.bufferedCount).toBe(0);
    // A real new session still works.
    const e2 = registry.beginSession('A');
    expect(registry.publish(frame('A', e2, 1))).toEqual({ accepted: true, deliveredTo: 2 });
    expect((await sub.next()).value).toMatchObject({ sessionEpoch: e2 });
  });

  it('deleteTrip fences the same way, and a newer server epoch is accepted', () => {
    const registry = new TripStreamRegistry();
    expect(registry.publish(frame('x', 500, 1)).accepted).toBe(true);
    registry.deleteTrip('x');
    expect(registry.publish(frame('x', 500, 2))).toEqual({ accepted: false, reason: 'stale_epoch' });
    expect(registry.publish(frame('fresh', 7, 1))).toEqual({ accepted: false, reason: 'stale_epoch' });
    expect(registry.publish(frame('x', 501, 1)).accepted).toBe(true);
    expect(registry.publish(frame('fresh', registry.beginSession('fresh'), 1)).accepted).toBe(true);
  });
});

describe('Round 2: publish is safe against re-entrant close', () => {
  it('a data getter that closes the registry leaves no trip behind', () => {
    const registry = new TripStreamRegistry();
    const envelope = {
      tripId: 't',
      sessionEpoch: 1,
      sequence: 1,
      timestampMs: 1,
      get data(): GpsFix {
        registry.close();
        return fix(1);
      },
    };
    expect(registry.publish(envelope)).toEqual({ accepted: false, reason: 'registry_closed' });
    expect(registry.tripCount).toBe(0);
    expect(registry.closed).toBe(true);
  });
});

describe('m1: epoch overflow', () => {
  it('throws a clean error instead of passing Number.MAX_SAFE_INTEGER', () => {
    const registry = new TripStreamRegistry();
    expect(registry.publish(frame('x', Number.MAX_SAFE_INTEGER, 1)).accepted).toBe(true);
    expect(() => registry.beginSession('y')).toThrow(RouteProgressError);
    expect(() => registry.beginSession('x')).toThrow(/epoch space exhausted/);
    expect(registry.getTripState('y')).toBeUndefined();
    // The registry keeps working at the top epoch.
    expect(registry.publish(frame('x', Number.MAX_SAFE_INTEGER, 2)).accepted).toBe(true);
  });
});

describe('M1: published envelopes are snapshotted', () => {
  it('mutating the caller object after publish changes nothing', async () => {
    const registry = new TripStreamRegistry();
    const e1 = registry.beginSession('t');
    const sub = registry.subscribe('t');
    const envelope = frame('t', e1, 1) as { -readonly [K in keyof TripUpdate]: TripUpdate[K] };
    expect(registry.publish(envelope).accepted).toBe(true);
    envelope.sequence = 999;
    envelope.sessionEpoch = 1e9; // would bypass the buffered-frame epoch check
    envelope.tripId = 'other';

    const e2 = registry.beginSession('t');
    expect(registry.publish(frame('t', e2, 1)).accepted).toBe(true);
    const got = await sub.next();
    // The stale e1 frame was skipped; the buffered copy kept its real epoch.
    expect(got.value).toMatchObject({ tripId: 't', sessionEpoch: e2, sequence: 1 });
    expect(Object.isFrozen(got.value)).toBe(true);
  });

  it('a buffered frame keeps its original values and de-duplication holds', async () => {
    const registry = new TripStreamRegistry();
    const sub = registry.subscribe('t');
    const envelope = frame('t', 1, 1) as { -readonly [K in keyof TripUpdate]: TripUpdate[K] };
    registry.publish(envelope);
    envelope.sequence = 50;
    expect(registry.publish(frame('t', 1, 1))).toEqual({ accepted: false, reason: 'duplicate' });
    expect((await sub.next()).value?.sequence).toBe(1);
  });
});

describe('M2: frames without data are rejected before touching state', () => {
  it('does not advance the epoch or the sequence', () => {
    const registry = new TripStreamRegistry();
    const epoch = registry.beginSession('t');
    expect(registry.publish(frame('t', epoch, 1)).accepted).toBe(true);
    const noData = { tripId: 't', sessionEpoch: epoch + 5, sequence: 10, timestampMs: 10 };
    const undefinedData = { ...noData, data: undefined };
    for (const bad of [noData, undefinedData]) {
      expect(registry.publish(bad as unknown as TripUpdate)).toEqual({ accepted: false, reason: 'invalid' });
    }
    expect(registry.currentEpoch('t')).toBe(epoch);
    expect(registry.getTripState('t')?.lastSequence).toBe(1);
    expect(registry.publish(frame('t', epoch, 2)).accepted).toBe(true);
    expect(registry.publish({ tripId: 'new', sessionEpoch: 3, timestampMs: 1 } as unknown as TripUpdate).accepted).toBe(
      false,
    );
    expect(registry.getTripState('new')).toBeUndefined();
  });

  it('treats a throwing getter as an invalid frame', () => {
    const registry = new TripStreamRegistry();
    const hostile = {
      tripId: 't',
      sessionEpoch: 1,
      timestampMs: 1,
      get data(): never {
        throw new Error('boom');
      },
    };
    expect(registry.publish(hostile as unknown as TripUpdate)).toEqual({ accepted: false, reason: 'invalid' });
  });
});

describe('M3: subscription-only trips are pruned', () => {
  it('leaves no map entries after 100k unique subscribe/return pairs', async () => {
    const registry = new TripStreamRegistry();
    for (let i = 0; i < 100_000; i++) {
      const sub = registry.subscribe(`trip-${String(i)}`);
      await sub.return();
    }
    expect(registry.tripCount).toBe(0);
  });

  it('prunes on abort and on end-of-iteration too, but keeps trips with session state', async () => {
    const registry = new TripStreamRegistry();
    const controller = new AbortController();
    registry.subscribe('aborted', { signal: controller.signal });
    controller.abort();
    const ended = registry.subscribe('ended');
    const pending = ended.next();
    await ended.return();
    await expect(pending).resolves.toMatchObject({ done: true });
    expect(registry.tripCount).toBe(0);

    const live = registry.subscribe('live');
    registry.publish(frame('live', 1, 1));
    await live.return();
    expect(registry.tripCount).toBe(1); // de-duplication state must survive
    expect(registry.getTripState('live')?.lastSequence).toBe(1);
  });
});

describe('M4: abort listeners are detached immediately', () => {
  it('endTrip detaches the listener before the consumer drains', async () => {
    const registry = new TripStreamRegistry();
    const control = countingSignal();
    const sub = registry.subscribe('t', { signal: control.signal });
    registry.publish(frame('t', 1, 1));
    registry.publish(frame('t', 1, 2));
    expect(control.listeners()).toBe(1);
    registry.endTrip('t');
    expect(control.listeners()).toBe(0);
    expect(sub.bufferedCount).toBe(2);
    const got: number[] = [];
    for await (const u of sub) got.push(u.sequence ?? -1);
    expect(got).toEqual([1, 2]);
  });

  it('close detaches every listener immediately', () => {
    const registry = new TripStreamRegistry();
    const a = countingSignal();
    const b = countingSignal();
    registry.subscribe('a', { signal: a.signal });
    registry.subscribe('b', { signal: b.signal });
    registry.publish(frame('a', 1, 1));
    registry.close();
    expect(a.listeners()).toBe(0);
    expect(b.listeners()).toBe(0);
  });
});

describe('M5: spherical projection at high latitude', () => {
  const route: LatLon[] = [
    { lat: 80, lon: 0 },
    { lat: 80, lon: 10 },
  ];

  it('traveled + remaining equals the route length at 80°N across 10° of longitude', () => {
    const total = pathLengthMeters(route);
    for (const point of [
      { lat: 80.2, lon: 5 },
      { lat: 80, lon: 2.5 },
      { lat: 79.5, lon: 7.5 },
    ]) {
      const split = splitPathAtPoint(route, point);
      const divergence = Math.abs(pathLengthMeters(split.traveled) + pathLengthMeters(split.remaining) - total);
      expect(divergence).toBeLessThan(0.01);
      expect(pathLengthMeters(split.traveled)).toBeCloseTo(split.snap.distanceAlongMeters, 2);
    }
    for (const d of [1, total / 3, total / 2, total - 1]) {
      const split = splitPathAtDistance(route, d);
      expect(Math.abs(pathLengthMeters(split.traveled) + pathLengthMeters(split.remaining) - total)).toBeLessThan(0.01);
      expect(distanceMeters(route[0] ?? ORIGIN, interpolateAlong(route, d).point)).toBeCloseTo(d, 2);
    }
  });

  it('finds the true closest point on the great-circle segment', () => {
    const prepared = preparePath(route);
    const point = { lat: 80.4, lon: 4 };
    const snap = nearestOnPath(prepared, point);
    let best = Number.POSITIVE_INFINITY;
    for (let k = 0; k <= 2000; k++) {
      const sample = interpolateAlong(prepared, (prepared.totalDistanceMeters * k) / 2000).point;
      best = Math.min(best, distanceMeters(point, sample));
    }
    expect(snap.distanceFromPathMeters).toBeLessThanOrEqual(best + 1e-6);
    expect(distanceMeters(snap.snappedPoint, point)).toBeCloseTo(snap.distanceFromPathMeters, 6);
  });
});

describe('M6: antipodal fallback lines', () => {
  const half = Math.PI * EARTH_RADIUS_METERS;

  it('is one half great circle for exactly antipodal endpoints', () => {
    for (const [a, b] of [
      [
        { lat: 0, lon: 0 },
        { lat: 0, lon: 180 },
      ],
      [
        { lat: 90, lon: 0 },
        { lat: -90, lon: 0 },
      ],
      [
        { lat: 30, lon: -45 },
        { lat: -30, lon: 135 },
      ],
    ] as const) {
      const fallback = buildOfflineFallbackPath(a, b);
      expect(Math.abs(fallback.totalDistanceMeters - half)).toBeLessThan(1);
      expect(fallback.points.every((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon))).toBe(true);
      expect(buildOfflineFallbackPath(a, b).points).toEqual(fallback.points); // deterministic
    }
  });

  it('stays the great-circle length for near-antipodal endpoints', () => {
    const a = { lat: 0, lon: 0 };
    const b = { lat: 1e-9, lon: 179.9999999 };
    const fallback = buildOfflineFallbackPath(a, b);
    expect(Math.abs(fallback.totalDistanceMeters - distanceMeters(a, b))).toBeLessThan(1);
  });
});

describe('M7: PreparedPath internals are immutable', () => {
  it('rejects writes to cumulativeMeters instead of corrupting interpolation', () => {
    const prepared = preparePath([ORIGIN, offset(ORIGIN, 0, 1000)]);
    const before = interpolateAlong(prepared, 500).point;
    expect(Object.isFrozen(prepared.cumulativeMeters)).toBe(true);
    expect(() => (prepared.cumulativeMeters as number[]).fill(0)).toThrow(TypeError);
    expect(() => {
      (prepared.cumulativeMeters as number[])[1] = 0;
    }).toThrow(TypeError);
    expect(interpolateAlong(prepared, 500).point).toEqual(before);
    expect(prepared.totalDistanceMeters).toBeCloseTo(1000, 2);
  });
});

describe('m3: extreme finite angles', () => {
  it('never returns NaN', () => {
    expect(shortestBearingDelta(-1e308, 1e308)).toBeGreaterThanOrEqual(-180);
    expect(shortestBearingDelta(-1e308, 1e308)).toBeLessThan(180);
    expect(shortestBearingDelta(Number.MAX_VALUE, -Number.MAX_VALUE)).not.toBeNaN();
    expect(normalizeBearing(1e308)).not.toBeNaN();
    const smoother = new HeadingSmoother();
    smoother.update(-1e308);
    expect(smoother.update(1e308)?.headingDeg).not.toBeNaN();
    expect(() => bearingDeg({ lat: 1e308, lon: 0 }, ORIGIN)).toThrow(RouteProgressError);
    expect(() => bearingDeg(ORIGIN, { lat: 0, lon: -1e308 })).toThrow(RouteProgressError);
  });
});

// 1000 m east, then 1000 m north.
const ROUTE: LatLon[] = [ORIGIN, offset(ORIGIN, 0, 1000), offset(ORIGIN, 1000, 1000)];
const END = offset(ORIGIN, 1000, 1000);

/** Drives 10 m/s for 5 s (along 0 → 50) and returns the tracker. */
function cruising(): RouteProgressTracker {
  const tracker = new RouteProgressTracker();
  tracker.updateRoute(ROUTE, 200);
  for (let t = 0; t <= 5; t++) accepted(tracker.pushFix({ ...offset(ORIGIN, 0, t * 10), timestampMs: t * 1000 }));
  return tracker;
}

describe('C2: jump recovery needs coherent evidence and never corrupts progress', () => {
  it('(a) identical teleports never re-anchor', () => {
    const tracker = cruising();
    for (let t = 6; t <= 15; t++) {
      expect(tracker.pushFix({ ...END, timestampMs: t * 1000 })).toMatchObject({ reason: 'implausible_jump' });
    }
    const next = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 60), timestampMs: 16_000 }));
    expect(next.reanchored).toBe(false);
    expect(next.arrived).toBe(false);
    expect(next.snap.distanceAlongMeters).toBeCloseTo(60, 0);
  });

  it('(b) scattered jumps never re-anchor', () => {
    const tracker = cruising();
    const random = seededRandom(7);
    for (let t = 6; t <= 15; t++) {
      // Each jump lands kilometres from the previous one.
      const far = offset(ORIGIN, 3000 * (t % 2 === 0 ? 1 : -1) + random() * 500, 2000 * (t % 3) + random() * 500);
      expect(tracker.pushFix({ ...far, timestampMs: t * 1000 })).toMatchObject({ reason: 'implausible_jump' });
    }
    const next = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 60), timestampMs: 16_000 }));
    expect(next.reanchored).toBe(false);
    expect(next.snap.distanceAlongMeters).toBeCloseTo(60, 0);
  });

  it('(c) a stationary bad-accuracy burst at the destination never re-anchors or triggers arrival', () => {
    const tracker = cruising();
    const random = seededRandom(11);
    const updates: ProgressUpdate[] = [];
    // Multipath burst: a slightly wobbling cluster at the route end.
    for (let t = 6; t <= 10; t++) {
      const r = tracker.pushFix({ ...offset(END, random() * 2, random() * 2), timestampMs: t * 1000, accuracyMeters: 45 });
      expect(r).toMatchObject({ accepted: false, reason: 'implausible_jump' });
    }
    // Genuine fixes again: the vehicle never left along ≈ 50 m.
    for (let t = 11; t <= 20; t++) {
      const r = tracker.pushFix({ ...offset(ORIGIN, random() * 2, 50 + random() * 2), timestampMs: t * 1000 });
      if (r.accepted) updates.push(r);
    }
    for (const u of updates) {
      expect(u.arrived).toBe(false);
      expect(u.reanchored).toBe(false);
      expect(u.progressRatio).toBeLessThan(0.25);
    }
    const last = updates.at(-1);
    expect(last?.fix.timestampMs).toBe(20_000);
    expect(last?.distanceFromPathMeters).toBeLessThan(5);
    expect(last?.snap.distanceAlongMeters).toBeGreaterThan(45);
    expect(last?.snap.distanceAlongMeters).toBeLessThan(60);
  });

  /** A straight east-bound route of `meters`, and a fix `east` meters along it at `t` seconds. */
  const line = (meters: number): LatLon[] => [ORIGIN, offset(ORIGIN, 0, meters)];
  const east = (meters: number, t: number): GpsFix => ({ ...offset(ORIGIN, 0, meters), timestampMs: t * 1000 });

  /** Feeds `positions` at 1 s steps; returns every result. */
  function feed(tracker: RouteProgressTracker, positions: number[]): FixResult[] {
    return positions.map((m, t) => tracker.pushFix(east(m, t)));
  }

  function expectGenuineTail(results: FixResult[], tail: number[]): void {
    for (const r of results) if (r.accepted) expect(r.arrived).toBe(false);
    const genuine = results.slice(-tail.length);
    genuine.forEach((r, i) => {
      const u = accepted(r);
      expect(u.reanchored).toBe(false);
      expect(u.snap.distanceAlongMeters).toBeCloseTo(tail[i] ?? -1, 0);
    });
  }

  it('(d) an identical teleport cannot be waited out until it looks plausible (200 m route)', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(line(200), 20);
    const results = feed(tracker, [0, 200, 200, 200, 0, 1, 2, 3]);
    // 200 m in 3 s is under maxSpeedMs, but it is still the same rejected teleport.
    for (const r of results.slice(1, 4)) expect(r).toMatchObject({ accepted: false, reason: 'implausible_jump' });
    expectGenuineTail(results, [0, 1, 2, 3]);
  });

  it('(e) a teleport cluster jittering in place never re-anchors (250 m route)', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(line(250), 25);
    const results = feed(tracker, [0, 248, 249, 250, 249, 250, 0, 1, 2, 3]);
    for (const r of results.slice(1, 6)) expect(r).toMatchObject({ accepted: false, reason: 'implausible_jump' });
    expectGenuineTail(results, [0, 1, 2, 3]);
  });

  it('(f) a genuine tunnel exit with no preceding rejection is accepted at once', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(line(1000), 100);
    accepted(tracker.pushFix(east(0, 0)));
    accepted(tracker.pushFix(east(10, 1)));
    // 30 s without fixes, then 300 m further along: 10 m/s.
    const exit = accepted(tracker.pushFix(east(310, 31)));
    expect(exit.reanchored).toBe(false);
    expect(exit.snap.distanceAlongMeters).toBeCloseTo(310, 0);
    expect(accepted(tracker.pushFix(east(320, 32))).snap.distanceAlongMeters).toBeCloseTo(320, 0);
  });

  it('(g) updateRoute discards a pending jump run (1 km route)', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(line(1000), 100);
    const before = feed(tracker, [0, 998, 999]);
    expect(before[1]).toMatchObject({ reason: 'implausible_jump' });
    expect(before[2]).toMatchObject({ reason: 'implausible_jump' });
    tracker.updateRoute(line(1000), 100);
    expect(tracker.pushFix(east(1000, 3))).toMatchObject({ accepted: false, reason: 'implausible_jump' });
    const genuine = accepted(tracker.pushFix(east(4, 4)));
    expect(genuine.snap.distanceAlongMeters).toBeCloseTo(4, 0);
    expect(genuine.arrived).toBe(false);
  });

  it('(h) a moving track re-anchors but a burst re-sent at the same spot later does not', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(line(2000), 200);
    accepted(tracker.pushFix(east(0, 0)));
    // A plausible fix close to (but not at) a short spurious jump is not swallowed by the burst.
    expect(tracker.pushFix({ ...offset(ORIGIN, 0, 40), timestampMs: 100 })).toMatchObject({ reason: 'implausible_jump' });
    expect(accepted(tracker.pushFix(east(10, 1))).snap.distanceAlongMeters).toBeCloseTo(10, 0);
  });
});

describe('C3: snap window is bounded by plausible travel', () => {
  // 100 m out and 100 m back along the same road.
  const UTURN: LatLon[] = [ORIGIN, offset(ORIGIN, 0, 100), ORIGIN];

  it('a 1 m wobble cannot skip a U-turn', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(UTURN, 20);
    expect(accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 0), timestampMs: 0 })).snap.distanceAlongMeters).toBe(0);
    accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 10), timestampMs: 1000 }));
    const wobble = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 9), timestampMs: 2000 }));
    expect(Math.abs(wobble.snap.distanceAlongMeters - 10)).toBeLessThan(0.5);
    expect(wobble.arrived).toBe(false);
  });

  it('a long stop does not widen the window: displacement bounds it', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(UTURN, 20);
    accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 0), timestampMs: 0 }));
    accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 10), timestampMs: 1000 }));
    // 6 s later the fix is 1 m back: 30 m + 50 m/s × 6 s would reach the return leg, 1 m of movement does not.
    const later = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 9), timestampMs: 7000 }));
    expect(later.snap.distanceAlongMeters).toBeCloseTo(10, 0);
    expect(later.arrived).toBe(false);
  });

  it('45 m out-and-back: 0, 10, 9 stays at 10 m', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute([ORIGIN, offset(ORIGIN, 0, 45), ORIGIN], 10);
    let last: ProgressUpdate | null = null;
    for (const [t, m] of [0, 10, 9].entries()) last = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, m), timestampMs: t * 1000 }));
    expect(last?.snap.distanceAlongMeters).toBeCloseTo(10, 0);
    expect(last?.arrived).toBe(false);
  });

  it('100 m out-and-back: 0 … 61, 60 stays at 61 m', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(UTURN, 20);
    const positions = [0, 10, 20, 30, 40, 50, 61, 60];
    let last: ProgressUpdate | null = null;
    for (const [t, m] of positions.entries()) last = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, m), timestampMs: t * 1000 }));
    expect(last?.snap.distanceAlongMeters).toBeCloseTo(61, 0);
    expect(last?.arrived).toBe(false);
  });

  it('a single backward glitch cannot skip the U-turn, even a large one', () => {
    for (const back of [25, 60]) {
      const tracker = new RouteProgressTracker();
      tracker.updateRoute(UTURN, 20);
      const positions = [0, 10, 20, 30, 40, 50, 61, 61 - back, 62];
      let worst = 0;
      for (const [t, m] of positions.entries()) {
        const u = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, m), timestampMs: t * 1000 }));
        // Progress only moves on on-route fixes; an off-route fix never moves it.
        if (u.distanceFromPathMeters <= u.reroute.thresholdMeters) worst = Math.max(worst, u.snap.distanceAlongMeters);
        expect(u.arrived).toBe(false);
      }
      expect(worst).toBeLessThan(70);
      expect(tracker.lastUpdate?.snap.distanceAlongMeters).toBeCloseTo(62, 0);
    }
  });

  it('a vehicle driving around the apex advances smoothly', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(UTURN, 20);
    // Positions east of the origin: out to the apex at 100 m and back.
    const positions = [0, 20, 40, 60, 80, 100, 80, 60, 40, 20, 0];
    const along = positions.map((m, t) =>
      accepted(tracker.pushFix({ ...offset(ORIGIN, 0, m), timestampMs: t * 1000 })).snap.distanceAlongMeters,
    );
    along.forEach((a, t) => expect(a).toBeCloseTo(t * 20, 0));
    expect(tracker.lastUpdate?.arrived).toBe(true);
  });

  it('recovers onto the return leg after a gap over the apex once the reverse motion is sustained', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(UTURN, 20);
    accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 0), timestampMs: 0 }));
    accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 10), timestampMs: 1000 }));
    // No fixes over the apex; GPS returns on the way back, driving west at 10 m/s.
    const at = (m: number, t: number): ProgressUpdate =>
      accepted(tracker.pushFix({ ...offset(ORIGIN, 0, m), timestampMs: t * 1000 }));
    expect(at(60, 12).snap.distanceAlongMeters).toBeCloseTo(60, 0); // ambiguous: outbound kept
    expect(at(45, 13).snap.distanceAlongMeters).toBeCloseTo(60, 0); // 15 m back: within GPS margin
    expect(at(30, 14).snap.distanceAlongMeters).toBeCloseTo(60, 0); // 30 m back: first reverse fix, not yet
    expect(at(15, 15).snap.distanceAlongMeters).toBeCloseTo(185, 0); // sustained: return leg
    const home = at(0, 16);
    expect(home.snap.distanceAlongMeters).toBeCloseTo(200, 0);
    expect(home.arrived).toBe(true);
  });

  it('is configurable', () => {
    expect(() => new RouteProgressTracker({ lookaheadSpeedMs: -1 })).toThrow(RouteProgressError);
    expect(() => new RouteProgressTracker({ snapMarginMeters: Number.NaN })).toThrow(RouteProgressError);
    expect(() => new RouteProgressTracker({ reanchorMinTravelMeters: -1 })).toThrow(RouteProgressError);
    // A 5 m margin treats 10 m of reverse movement as evidence, so recovery comes one fix earlier.
    const tracker = new RouteProgressTracker({ snapMarginMeters: 5 });
    tracker.updateRoute(UTURN, 20);
    const at = (m: number, t: number): ProgressUpdate =>
      accepted(tracker.pushFix({ ...offset(ORIGIN, 0, m), timestampMs: t * 1000 }));
    at(0, 0);
    at(10, 1);
    expect(at(60, 12).snap.distanceAlongMeters).toBeCloseTo(60, 0);
    expect(at(50, 13).snap.distanceAlongMeters).toBeCloseTo(60, 0);
    expect(at(40, 14).snap.distanceAlongMeters).toBeCloseTo(160, 0);
  });
});

describe('M8: route-free samples cannot prime a re-anchor', () => {
  it('clearRoute resets the jump run and no_route fixes are not counted', () => {
    const tracker = cruising();
    const far = offset(ORIGIN, 0, 900);
    // Two coherent jumps before the route is cleared...
    expect(tracker.pushFix({ ...far, timestampMs: 6000 })).toMatchObject({ reason: 'implausible_jump' });
    expect(tracker.pushFix({ ...offset(far, 0, 10), timestampMs: 7000 })).toMatchObject({ reason: 'implausible_jump' });
    tracker.clearRoute();
    // ...and more while no route is installed.
    for (let t = 8; t <= 12; t++) {
      expect(tracker.pushFix({ ...offset(far, 0, (t - 6) * 10), timestampMs: t * 1000 })).toMatchObject({
        reason: 'no_route',
      });
    }
    tracker.updateRoute(ROUTE, 200);
    // The first jump after the new route starts a fresh run.
    expect(tracker.pushFix({ ...offset(far, 0, 70), timestampMs: 13_000 })).toMatchObject({
      reason: 'implausible_jump',
    });
    expect(tracker.pushFix({ ...offset(far, 0, 80), timestampMs: 14_000 })).toMatchObject({
      reason: 'implausible_jump',
    });
    expect(accepted(tracker.pushFix({ ...offset(far, 0, 90), timestampMs: 15_000 })).reanchored).toBe(true);
  });
});

describe('Round 2: GPS fixes are read once and copied', () => {
  it('mutating and re-sending the same fix object is not a stale timestamp', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(ROUTE, 200);
    const mutable = { ...ORIGIN, timestampMs: 0 };
    const first = accepted(tracker.pushFix(mutable));
    mutable.timestampMs = 1000;
    mutable.lon = offset(ORIGIN, 0, 10).lon;
    const second = accepted(tracker.pushFix(mutable));
    expect(second.snap.distanceAlongMeters).toBeCloseTo(10, 0);
    // The accepted update holds a frozen copy, not the caller's object.
    expect(first.fix.timestampMs).toBe(0);
    expect(Object.isFrozen(second.fix)).toBe(true);
  });

  it('a throwing getter is an invalid_fix and changes no state', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(ROUTE, 200);
    accepted(tracker.pushFix({ ...ORIGIN, timestampMs: 0 }));
    for (const key of ['lat', 'lon', 'timestampMs', 'accuracyMeters', 'speedMs', 'headingDeg'] as const) {
      const hostile = { ...offset(ORIGIN, 0, 10), timestampMs: 1000 };
      Object.defineProperty(hostile, key, {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      let result: FixResult | undefined;
      expect(() => {
        result = tracker.pushFix(hostile as GpsFix);
      }).not.toThrow();
      expect(result).toMatchObject({ accepted: false, reason: 'invalid_fix' });
      expect(result?.fix).toBe(hostile);
    }
    expect(tracker.lastUpdate?.fix.timestampMs).toBe(0);
    expect(accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 10), timestampMs: 1000 })).snap.distanceAlongMeters).toBeCloseTo(
      10,
      0,
    );
  });
});

describe('m2: extreme finite timestamps', () => {
  it('rejects timestamps outside the date range instead of throwing', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(ROUTE, 200);
    expect(tracker.pushFix({ ...ORIGIN, timestampMs: -1e308 })).toMatchObject({ reason: 'invalid_fix' });
    expect(tracker.pushFix({ ...ORIGIN, timestampMs: 1e308 })).toMatchObject({ reason: 'invalid_fix' });
    expect(accepted(tracker.pushFix({ ...ORIGIN, timestampMs: -8.64e15 })).accepted).toBe(true);
    const far = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 10), timestampMs: 8.64e15 }));
    expect(Number.isFinite(far.snap.distanceAlongMeters)).toBe(true);
    expect(far.headingDeg).not.toBeNaN();
  });
});

describe('shortcut onto a later part of the route still works', () => {
  it('joins the route after skipping a loop when the drive is plausible', () => {
    // East 200 m, a 300 m loop north and back, then east 500 m.
    const route: LatLon[] = [
      ORIGIN,
      offset(ORIGIN, 0, 200),
      offset(ORIGIN, 300, 200),
      offset(ORIGIN, 300, 300),
      offset(ORIGIN, 0, 300),
      offset(ORIGIN, 0, 800),
    ];
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(route, 100);
    let last: ProgressUpdate | null = null;
    // The vehicle skips the loop and drives straight east at 10 m/s.
    for (let t = 0; t <= 50; t++) last = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, t * 10), timestampMs: t * 1000 }));
    expect(last?.snap.distanceAlongMeters).toBeCloseTo(1100, 0);
    expect(last?.distanceFromPathMeters).toBeLessThan(1);
    expect(last?.arrived).toBe(false);
  });
});
