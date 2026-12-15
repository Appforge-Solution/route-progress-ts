import { describe, expect, it } from 'vitest';
import {
  RouteProgressError,
  RouteProgressTracker,
  buildOfflineFallbackPath,
  interpolateAlong,
  preparePath,
  shortestBearingDelta,
  type FixResult,
  type GpsFix,
  type LatLon,
  type ProgressUpdate,
} from '../src/index.js';
import { ORIGIN, offset, seededRandom } from './helpers.js';

// 1000 m east, then 1000 m north; the router says 200 s.
const ROUTE: LatLon[] = [ORIGIN, offset(ORIGIN, 0, 1000), offset(ORIGIN, 1000, 1000)];
const DURATION_SEC = 200;

function accepted(result: FixResult): ProgressUpdate {
  if (!result.accepted) throw new Error(`fix rejected: ${result.reason}`);
  return result;
}

function jittered(point: LatLon, random: () => number, meters: number): LatLon {
  return offset(point, (random() - 0.5) * 2 * meters, (random() - 0.5) * 2 * meters);
}

describe('RouteProgressTracker end-to-end trip', () => {
  it('drives the whole route through GPS jitter without a single reroute', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(ROUTE, DURATION_SEC);
    const random = seededRandom(2026);
    const route = preparePath(ROUTE);
    let lastAlong = -1;
    let lastRotation: number | null = null;
    const updates: ProgressUpdate[] = [];

    for (let t = 0; t <= 200; t++) {
      const truth = interpolateAlong(route, t * 10).point;
      const p = jittered(truth, random, 8);
      const speedMs = 10 + (random() - 0.5) * 2; // Doppler speed from the device
      const u = accepted(tracker.pushFix({ ...p, timestampMs: t * 1000, accuracyMeters: 8, speedMs }));
      updates.push(u);

      expect(u.reroute.shouldReroute).toBe(false);
      expect(u.distanceFromPathMeters).toBeLessThan(15);
      expect(u.snap.distanceAlongMeters).toBeGreaterThanOrEqual(lastAlong);
      lastAlong = u.snap.distanceAlongMeters;
      // Seamless split under the marker.
      expect(u.traveled.at(-1)).toBe(u.snap.snappedPoint);
      expect(u.remaining[0]).toBe(u.snap.snappedPoint);
      // Continuous rotation, never a wrap-around jump.
      if (lastRotation !== null && u.rotationDeg !== null) {
        expect(Math.abs(u.rotationDeg - lastRotation)).toBeLessThanOrEqual(90);
      }
      lastRotation = u.rotationDeg;
    }

    for (const u of updates.slice(10, 90)) expect(u.headingDeg).toBeCloseTo(90, 1);
    for (const u of updates.slice(115, 195)) {
      expect(Math.abs(shortestBearingDelta(u.headingDeg ?? 180, 0))).toBeLessThan(1);
    }

    const halfway = updates[100];
    expect(halfway?.etaSeconds).toBeGreaterThan(85);
    expect(halfway?.etaSeconds).toBeLessThan(115);
    expect(halfway?.speedMs).toBeGreaterThan(7);
    expect(halfway?.speedMs).toBeLessThan(13);
    expect(halfway?.etaAtMs).toBeCloseTo(100_000 + (halfway?.etaSeconds ?? 0) * 1000, 6);

    const last = updates.at(-1);
    expect(last?.arrived).toBe(true);
    expect(last?.etaSeconds).toBe(0);
    expect(last?.progressRatio).toBeGreaterThan(0.99);
  });

  it('keeps progress on the right pass of a self-crossing route', () => {
    const crossing: LatLon[] = [
      ORIGIN,
      offset(ORIGIN, 0, 1000),
      offset(ORIGIN, 300, 1000),
      offset(ORIGIN, 300, 500),
      offset(ORIGIN, -300, 500),
      offset(ORIGIN, -300, 1500),
    ];
    const route = preparePath(crossing);
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(route, 300);
    const random = seededRandom(99);
    let previous = 0;
    for (let t = 0; t * 10 <= route.totalDistanceMeters; t++) {
      const truth = interpolateAlong(route, t * 10).point;
      const u = accepted(tracker.pushFix({ ...jittered(truth, random, 6), timestampMs: t * 1000 }));
      const along = u.snap.distanceAlongMeters;
      expect(along).toBeGreaterThanOrEqual(previous);
      expect(along - previous).toBeLessThan(40);
      expect(Math.abs(along - t * 10)).toBeLessThan(20);
      previous = along;
    }
  });

  it('holds heading and progress while waiting at a red light', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(ROUTE, DURATION_SEC);
    const route = preparePath(ROUTE);
    for (let t = 0; t <= 50; t++) {
      accepted(tracker.pushFix({ ...interpolateAlong(route, t * 10).point, timestampMs: t * 1000 }));
    }
    const stopAt = interpolateAlong(route, 500).point;
    const headingBeforeStop = tracker.lastUpdate?.headingDeg;
    expect(headingBeforeStop).toBeCloseTo(90, 1);
    const random = seededRandom(5);
    let maxAlong = 0;
    for (let t = 51; t <= 90; t++) {
      const u = accepted(tracker.pushFix({ ...jittered(stopAt, random, 6), timestampMs: t * 1000, speedMs: 0 }));
      expect(u.headingDeg).toBe(headingBeforeStop);
      expect(u.snap.distanceAlongMeters).toBeGreaterThanOrEqual(maxAlong);
      maxAlong = u.snap.distanceAlongMeters;
      expect(u.reroute.shouldReroute).toBe(false);
    }
    // Jitter can ratchet progress forward by at most the noise amplitude.
    expect(maxAlong).toBeLessThan(510);
  });

  it('does not spin a parked off-route vehicle', () => {
    const tracker = new RouteProgressTracker({ minMoveMeters: 5 });
    tracker.updateRoute(ROUTE, DURATION_SEC);
    accepted(tracker.pushFix({ ...offset(ORIGIN, -120, 100), timestampMs: 0 }));
    const first = accepted(tracker.pushFix({ ...offset(ORIGIN, -120, 120), timestampMs: 2000 }));
    expect(first.headingDeg).toBeCloseTo(90, 0);
    const random = seededRandom(3);
    for (let t = 3; t < 60; t++) {
      const u = accepted(
        tracker.pushFix({ ...jittered(offset(ORIGIN, -120, 120), random, 1.5), timestampMs: t * 1000 }),
      );
      expect(u.headingDeg).toBe(first.headingDeg);
    }
  });
});

describe('RouteProgressTracker fix rejection', () => {
  const start = (): RouteProgressTracker => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(ROUTE, DURATION_SEC);
    accepted(tracker.pushFix({ ...ORIGIN, timestampMs: 0 }));
    return tracker;
  };

  it('rejects a GPS teleport and continues with the next good fix', () => {
    const tracker = start();
    accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 10), timestampMs: 1000 }));
    const teleport = tracker.pushFix({ ...offset(ORIGIN, 5000, 5000), timestampMs: 1500 });
    expect(teleport).toMatchObject({ accepted: false, reason: 'implausible_jump' });
    const next = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 20), timestampMs: 2000 }));
    expect(next.reanchored).toBe(false);
    expect(next.snap.distanceAlongMeters).toBeCloseTo(20, 0);
  });

  it('re-anchors after repeated consistent jumps without teleporting progress', () => {
    const tracker = start();
    const elsewhere = offset(ORIGIN, 0, 800);
    // The vehicle reports 800 m east, 1 s after a fix at the origin, then drives on at 10 m/s.
    const at = (t: number): GpsFix => ({ ...offset(elsewhere, 0, 10 * (t - 1)), timestampMs: t * 1000 });
    expect(tracker.pushFix(at(1)).accepted).toBe(false);
    expect(tracker.pushFix(at(2)).accepted).toBe(false);
    const third = accepted(tracker.pushFix(at(3)));
    expect(third.reanchored).toBe(true);
    // Progress may only advance as far as the vehicle could have driven (30 m + 50 m/s × 3 s).
    expect(third.snap.distanceAlongMeters).toBeLessThanOrEqual(180);
    expect(third.arrived).toBe(false);
    const fourth = accepted(tracker.pushFix(at(4)));
    expect(fourth.reanchored).toBe(false);
    // The plausibility window keeps growing, so progress catches up with the new position.
    let last = fourth;
    for (let t = 5; t <= 20; t++) last = accepted(tracker.pushFix(at(t)));
    expect(last.snap.distanceAlongMeters).toBeCloseTo(990, 0);
    expect(last.distanceFromPathMeters).toBeLessThan(1);
  });

  it('rejects low accuracy, stale timestamps and invalid fixes', () => {
    const tracker = start();
    expect(tracker.pushFix({ ...ORIGIN, timestampMs: 1000, accuracyMeters: 120 })).toMatchObject({
      reason: 'low_accuracy',
    });
    expect(tracker.pushFix({ ...ORIGIN, timestampMs: 0 })).toMatchObject({ reason: 'stale_timestamp' });
    expect(tracker.pushFix({ ...ORIGIN, timestampMs: -5 })).toMatchObject({ reason: 'stale_timestamp' });
    const invalid: GpsFix[] = [
      { lat: Number.NaN, lon: 0, timestampMs: 2000 },
      { lat: 95, lon: 0, timestampMs: 2000 },
      { lat: 0, lon: 0, timestampMs: Number.POSITIVE_INFINITY },
      { ...ORIGIN, timestampMs: 2000, speedMs: -1 },
      { ...ORIGIN, timestampMs: 2000, accuracyMeters: Number.NaN },
      { ...ORIGIN, timestampMs: 2000, headingDeg: Number.NaN },
    ];
    for (const fix of invalid) expect(tracker.pushFix(fix)).toMatchObject({ reason: 'invalid_fix' });
    expect(tracker.pushFix({ ...offset(ORIGIN, 0, 5), timestampMs: 2000 }).accepted).toBe(true);
  });

  it('rejects fixes before a route is installed', () => {
    const tracker = new RouteProgressTracker();
    expect(tracker.pushFix({ ...ORIGIN, timestampMs: 0 })).toMatchObject({ reason: 'no_route' });
  });
});

describe('RouteProgressTracker rerouting', () => {
  it('requests one reroute on a real detour and recovers on the new route', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(ROUTE, DURATION_SEC);
    const route = preparePath(ROUTE);
    let t = 0;
    for (; t <= 40; t++) {
      accepted(tracker.pushFix({ ...interpolateAlong(route, t * 10).point, timestampMs: t * 1000 }));
    }
    const turnPoint = offset(ORIGIN, 0, 400);
    let reroutes = 0;
    for (let k = 1; k <= 30; k++, t++) {
      const position = offset(turnPoint, k * 10, 0);
      const u = accepted(tracker.pushFix({ ...position, timestampMs: t * 1000 }));
      if (u.reroute.shouldReroute) {
        reroutes++;
        expect(k).toBe(6); // 50 m and 60 m off: two consecutive confirmations
        // The app fetches a new route and installs it.
        tracker.updateRoute([position, offset(position, 1000, 0)], 100);
        expect(tracker.routeRevision).toBe(2);
      }
    }
    expect(reroutes).toBe(1);
    const after = tracker.lastUpdate;
    expect(after?.routeRevision).toBe(2);
    expect(after?.snap.distanceAlongMeters).toBeCloseTo(240, 0);
  });

  it('relaxes off-route detection on an offline fallback line', () => {
    const destination = offset(ORIGIN, 2000, 2000);
    const fallback = buildOfflineFallbackPath(ORIGIN, destination);
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(fallback, null);
    expect(tracker.isFallback).toBe(true);

    const first = accepted(tracker.pushFix({ ...ORIGIN, timestampMs: 0 }));
    expect(first.isFallback).toBe(true);
    expect(first.etaSeconds).toBeNull();

    // Real roads wander up to 70 m either side of the straight north-east line.
    const line = preparePath(fallback.points);
    let maxOffLine = 0;
    for (let t = 1; t <= 60; t++) {
      const onLine = interpolateAlong(line, t * 12).point;
      const lateral = 70 * Math.sin((2 * Math.PI * t) / 20);
      const wander = offset(onLine, lateral / Math.SQRT2, -lateral / Math.SQRT2);
      const u = accepted(tracker.pushFix({ ...wander, timestampMs: t * 1000, speedMs: 12 }));
      maxOffLine = Math.max(maxOffLine, u.distanceFromPathMeters);
      expect(u.reroute.shouldReroute).toBe(false);
      expect(u.etaSeconds).toBeCloseTo(u.remainingDistanceMeters / (u.speedMs ?? 1), 6);
    }
    // Far enough off line that a road route would have been rerouted.
    expect(maxOffLine).toBeGreaterThan(60);
  });
});

describe('RouteProgressTracker ETA', () => {
  it('blends route duration with measured speed', () => {
    const tracker = new RouteProgressTracker({ speedSmoothing: 1 });
    tracker.updateRoute(ROUTE, DURATION_SEC);
    accepted(tracker.pushFix({ ...ORIGIN, timestampMs: 0, speedMs: 5 }));
    const u = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 500), timestampMs: 100_000, speedMs: 5 }));
    const byRoute = (DURATION_SEC * 1500) / 2000;
    const bySpeed = 1500 / 5;
    expect(u.etaSeconds).toBeCloseTo(0.65 * byRoute + 0.35 * bySpeed, 0);
  });

  it('ignores measured speed when stopped', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(ROUTE, DURATION_SEC);
    const u = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 1000), timestampMs: 0, speedMs: 0 }));
    expect(u.etaSeconds).toBeCloseTo(100, 0);
  });

  it('supports resuming mid-route and validates input', () => {
    const tracker = new RouteProgressTracker();
    tracker.updateRoute(ROUTE, DURATION_SEC, { initialDistanceAlongMeters: 1500 });
    // The crossing-free route has no earlier match, but the bias must still hold.
    const u = accepted(tracker.pushFix({ ...offset(ORIGIN, 0, 300), timestampMs: 0 }));
    expect(u.snap.distanceAlongMeters).toBeGreaterThanOrEqual(1500);
    expect(() => tracker.updateRoute(ROUTE, -1)).toThrow(RouteProgressError);
    expect(() => tracker.updateRoute([], 10)).toThrow(RouteProgressError);
    expect(() => new RouteProgressTracker({ maxSpeedMs: Number.NaN })).toThrow(RouteProgressError);
    tracker.reset();
    expect(tracker.route).toBeNull();
    expect(tracker.pushFix({ ...ORIGIN, timestampMs: 1 })).toMatchObject({ reason: 'no_route' });
  });
});
