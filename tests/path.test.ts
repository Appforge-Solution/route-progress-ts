import { describe, expect, it } from 'vitest';
import {
  RouteProgressError,
  buildOfflineFallbackPath,
  distanceMeters,
  interpolateAlong,
  nearestOnPath,
  pathLengthMeters,
  preparePath,
  splitPathAtDistance,
  splitPathAtPoint,
  toGeoJsonLineString,
  type LatLon,
} from '../src/index.js';
import { ORIGIN, offset, seededRandom } from './helpers.js';

// 1000 m east, then 500 m north.
const L_PATH: LatLon[] = [ORIGIN, offset(ORIGIN, 0, 1000), offset(ORIGIN, 500, 1000)];

/**
 * A route whose fourth leg crosses its first leg at 500 m east:
 * A(0,0) -> B(1000E) -> C(1000E,300N) -> D(500E,300N) -> E(500E,300S) -> F(1500E,300S).
 */
const CROSSING_PATH: LatLon[] = [
  ORIGIN,
  offset(ORIGIN, 0, 1000),
  offset(ORIGIN, 300, 1000),
  offset(ORIGIN, 300, 500),
  offset(ORIGIN, -300, 500),
  offset(ORIGIN, -300, 1500),
];

describe('nearestOnPath', () => {
  it('projects onto the closest segment', () => {
    const snap = nearestOnPath(L_PATH, offset(ORIGIN, 20, 400));
    expect(snap.segmentIndex).toBe(0);
    expect(snap.segmentT).toBeCloseTo(0.4, 3);
    expect(snap.distanceFromPathMeters).toBeCloseTo(20, 1);
    expect(snap.distanceAlongMeters).toBeCloseTo(400, 0);
    expect(snap.totalDistanceMeters).toBeCloseTo(1500, 0);
    expect(snap.remainingDistanceMeters).toBeCloseTo(1100, 0);
    expect(snap.progressRatio).toBeCloseTo(400 / 1500, 3);
  });

  it('snaps to the second leg', () => {
    const snap = nearestOnPath(L_PATH, offset(ORIGIN, 250, 1030));
    expect(snap.segmentIndex).toBe(1);
    expect(snap.distanceFromPathMeters).toBeCloseTo(30, 0);
    expect(snap.distanceAlongMeters).toBeCloseTo(1250, 0);
  });

  it('clamps before the start and after the end', () => {
    const before = nearestOnPath(L_PATH, offset(ORIGIN, 0, -100));
    expect(before.distanceAlongMeters).toBe(0);
    expect(before.snappedPoint).toEqual(ORIGIN);
    const after = nearestOnPath(L_PATH, offset(ORIGIN, 700, 1000));
    expect(after.remainingDistanceMeters).toBe(0);
    expect(after.progressRatio).toBe(1);
  });

  it('handles a single-point path', () => {
    const snap = nearestOnPath([ORIGIN], offset(ORIGIN, 30, 40));
    expect(snap.distanceFromPathMeters).toBeCloseTo(50, 0);
    expect(snap.totalDistanceMeters).toBe(0);
    expect(snap.progressRatio).toBe(1);
  });

  it('handles zero-length segments (duplicate vertices)', () => {
    const b = offset(ORIGIN, 0, 500);
    const snap = nearestOnPath([ORIGIN, b, b, offset(ORIGIN, 0, 1000)], offset(ORIGIN, 5, 700));
    expect(snap.distanceAlongMeters).toBeCloseTo(700, 0);
  });

  it('works across the antimeridian', () => {
    const path = [
      { lat: 10, lon: 179.99 },
      { lat: 10, lon: -179.99 },
    ];
    const snap = nearestOnPath(path, { lat: 10.0001, lon: 180 });
    expect(snap.segmentT).toBeCloseTo(0.5, 3);
    expect(snap.distanceFromPathMeters).toBeCloseTo(11.1, 0);
    expect(Math.abs(snap.snappedPoint.lon)).toBeCloseTo(180, 6);
  });

  it('rejects invalid paths and points', () => {
    expect(() => nearestOnPath([], ORIGIN)).toThrow(RouteProgressError);
    expect(() => nearestOnPath([ORIGIN, { lat: 95, lon: 0 }], ORIGIN)).toThrow(/path\[1\]/);
    expect(() => nearestOnPath(L_PATH, { lat: Number.NaN, lon: 0 })).toThrow(RouteProgressError);
    expect(() => nearestOnPath(L_PATH, ORIGIN, { minDistanceAlongMeters: Number.NaN })).toThrow(
      RouteProgressError,
    );
  });

  describe('forward-progress bias on self-crossing routes', () => {
    const crossing = offset(ORIGIN, 0, 500);
    const firstPassAlong = 500;
    const secondPassAlong = 1000 + 300 + 500 + 300; // 2100

    it('without a window, a noisy fix can snap to the wrong pass', () => {
      // 3 m north of the crossing: exactly on leg D->E, 3 m off leg A->B.
      const snap = nearestOnPath(CROSSING_PATH, offset(crossing, 3, 0));
      expect(snap.distanceAlongMeters).toBeGreaterThan(2000);
    });

    it('maxDistanceAlongMeters keeps the first pass on the first leg', () => {
      const snap = nearestOnPath(CROSSING_PATH, offset(crossing, 3, 0), {
        minDistanceAlongMeters: 450,
        maxDistanceAlongMeters: 800,
      });
      expect(snap.segmentIndex).toBe(0);
      expect(snap.distanceAlongMeters).toBeCloseTo(firstPassAlong, 0);
    });

    it('minDistanceAlongMeters prevents jumping back on the second pass', () => {
      // 3 m east of the crossing: exactly on leg A->B, 3 m off leg D->E.
      const noisy = offset(crossing, 0, 3);
      const unbiased = nearestOnPath(CROSSING_PATH, noisy);
      expect(unbiased.distanceAlongMeters).toBeLessThan(600);
      const biased = nearestOnPath(CROSSING_PATH, noisy, { minDistanceAlongMeters: 2050 });
      expect(biased.segmentIndex).toBe(3);
      expect(biased.distanceAlongMeters).toBeCloseTo(secondPassAlong, 0);
    });

    it('a U-turn route never snaps backward with the bias', () => {
      // Out 600 m east and back on the same road.
      const uTurn = [ORIGIN, offset(ORIGIN, 0, 600), ORIGIN];
      const p = offset(ORIGIN, 2, 200);
      expect(nearestOnPath(uTurn, p).distanceAlongMeters).toBeCloseTo(200, 0);
      expect(nearestOnPath(uTurn, p, { minDistanceAlongMeters: 700 }).distanceAlongMeters).toBeCloseTo(
        1000,
        0,
      );
    });

    it('clamps to the window edge when the closest point lies outside it', () => {
      const snap = nearestOnPath(L_PATH, offset(ORIGIN, 0, 100), { minDistanceAlongMeters: 300 });
      expect(snap.distanceAlongMeters).toBeCloseTo(300, 6);
      expect(snap.distanceFromPathMeters).toBeCloseTo(200, 0);
    });
  });
});

describe('splitPathAtPoint zero-gap invariant', () => {
  const lineLength = (points: LatLon[]): number => pathLengthMeters(points);

  it('traveled ends and remaining starts at the identical snapped point', () => {
    const random = seededRandom(42);
    const route: LatLon[] = [ORIGIN];
    let cursor = ORIGIN;
    for (let i = 0; i < 30; i++) {
      cursor = offset(cursor, (random() - 0.3) * 400, (random() - 0.3) * 400);
      route.push(cursor);
    }
    const prepared = preparePath(route);
    for (let k = 0; k < 300; k++) {
      const along = interpolateAlong(prepared, random() * prepared.totalDistanceMeters).point;
      const noisy = offset(along, (random() - 0.5) * 30, (random() - 0.5) * 30);
      const { traveled, remaining, snap } = splitPathAtPoint(prepared, noisy);
      expect(traveled.at(-1)).toBe(snap.snappedPoint);
      expect(remaining[0]).toBe(snap.snappedPoint);
      expect(traveled[0]).toEqual(route[0]);
      expect(remaining.at(-1)).toEqual(route.at(-1));
      expect(traveled.length).toBeGreaterThanOrEqual(2);
      expect(remaining.length).toBeGreaterThanOrEqual(2);
      const sum = lineLength(traveled) + lineLength(remaining);
      expect(Math.abs(sum - prepared.totalDistanceMeters)).toBeLessThan(1e-6 * prepared.totalDistanceMeters + 1e-6);
      // Linear interpolation inside a segment vs haversine: sub-centimeter at street scale.
      expect(Math.abs(lineLength(traveled) - snap.distanceAlongMeters)).toBeLessThan(0.01);
    }
  });

  it('does not duplicate a vertex when snapping exactly onto it', () => {
    const corner = L_PATH[1];
    if (corner === undefined) throw new Error('unreachable');
    const { traveled, remaining } = splitPathAtPoint(L_PATH, offset(corner, -20, 20));
    expect(traveled).toHaveLength(2);
    expect(remaining).toHaveLength(2);
    expect(traveled[1]).toEqual(corner);
    expect(remaining[0]).toEqual(corner);
  });

  it('keeps both lines valid LineStrings at the very start and end', () => {
    const start = splitPathAtPoint(L_PATH, offset(ORIGIN, 0, -50));
    expect(start.traveled).toHaveLength(2);
    expect(start.traveled[0]).toBe(start.traveled[1]);
    expect(start.remaining).toHaveLength(3);

    const end = splitPathAtPoint(L_PATH, offset(ORIGIN, 900, 1000));
    expect(end.remaining).toHaveLength(2);
    expect(end.remaining[0]).toBe(end.remaining[1]);
    expect(toGeoJsonLineString(end.remaining).coordinates).toHaveLength(2);
  });

  it('splitPathAtDistance matches interpolateAlong', () => {
    const split = splitPathAtDistance(L_PATH, 1200);
    expect(split.snap.distanceAlongMeters).toBe(1200);
    expect(split.traveled.at(-1)).toBe(split.remaining[0]);
    expect(split.traveled).toHaveLength(3);
  });

  it('exports GeoJSON as [lon, lat]', () => {
    expect(toGeoJsonLineString([{ lat: 1, lon: 2 }]).coordinates).toEqual([[2, 1]]);
  });
});

describe('interpolateAlong', () => {
  it('interpolates within segments and reports the segment bearing', () => {
    const mid = interpolateAlong(L_PATH, 500);
    // The segment is a great-circle arc: its midpoint sits ~2 cm north of the
    // parallel that the flat-earth `offset` helper follows.
    expect(distanceMeters(mid.point, offset(ORIGIN, 0, 500))).toBeLessThan(0.05);
    expect(distanceMeters(L_PATH[0] ?? ORIGIN, mid.point)).toBeCloseTo(500, 6);
    expect(mid.segmentBearingDeg).toBeCloseTo(90, 0);
    const north = interpolateAlong(L_PATH, 1250);
    expect(distanceMeters(north.point, offset(ORIGIN, 250, 1000))).toBeLessThan(0.05);
    expect(north.segmentBearingDeg).toBeCloseTo(0, 0);
  });

  it('clamps outside the route and returns exact endpoints', () => {
    expect(interpolateAlong(L_PATH, -10).point).toEqual(L_PATH[0]);
    expect(interpolateAlong(L_PATH, 1e9).point).toEqual(L_PATH[2]);
    expect(() => interpolateAlong(L_PATH, Number.NaN)).toThrow(RouteProgressError);
  });

  it('is the inverse of nearestOnPath along the route', () => {
    const prepared = preparePath(CROSSING_PATH);
    for (let d = 0; d <= prepared.totalDistanceMeters; d += 37) {
      const p = interpolateAlong(prepared, d).point;
      const snap = nearestOnPath(prepared, p, { minDistanceAlongMeters: Math.max(0, d - 5), maxDistanceAlongMeters: d + 5 });
      expect(snap.distanceAlongMeters).toBeCloseTo(d, 3);
      expect(snap.distanceFromPathMeters).toBeLessThan(0.01);
    }
  });
});

describe('buildOfflineFallbackPath', () => {
  const destination = offset(ORIGIN, 3000, 4000);

  it('builds a tagged great-circle line', () => {
    const fallback = buildOfflineFallbackPath(ORIGIN, destination, 10);
    expect(fallback.isFallback).toBe(true);
    expect(fallback.points).toHaveLength(11);
    expect(fallback.points[0]).toEqual(ORIGIN);
    expect(fallback.points.at(-1)).toEqual(destination);
    expect(fallback.totalDistanceMeters).toBeCloseTo(distanceMeters(ORIGIN, destination), 0);
  });

  it('handles identical endpoints and validates steps', () => {
    const same = buildOfflineFallbackPath(ORIGIN, ORIGIN);
    expect(same.totalDistanceMeters).toBe(0);
    expect(() => buildOfflineFallbackPath(ORIGIN, destination, 0)).toThrow(RouteProgressError);
    expect(() => buildOfflineFallbackPath(ORIGIN, destination, 2.5)).toThrow(RouteProgressError);
    expect(() => buildOfflineFallbackPath(ORIGIN, { lat: 0, lon: Number.NaN })).toThrow(RouteProgressError);
  });

  it('crosses the antimeridian without wrapping the long way', () => {
    const line = buildOfflineFallbackPath({ lat: 0, lon: 179.5 }, { lat: 0, lon: -179.5 }, 4);
    expect(line.totalDistanceMeters).toBeLessThan(120_000);
    for (const p of line.points) expect(Math.abs(p.lon)).toBeGreaterThan(179);
  });
});
