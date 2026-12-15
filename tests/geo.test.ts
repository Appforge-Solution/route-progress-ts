import { describe, expect, it } from 'vitest';
import {
  RouteProgressError,
  assertLatLon,
  bearingDeg,
  bearingIfMoved,
  distanceMeters,
  isValidLatLon,
  normalizeBearing,
  shortestBearingDelta,
} from '../src/index.js';
import { ORIGIN, offset } from './helpers.js';

describe('coordinate validation', () => {
  it.each([
    [{ lat: Number.NaN, lon: 0 }],
    [{ lat: 0, lon: Number.POSITIVE_INFINITY }],
    [{ lat: 90.0001, lon: 0 }],
    [{ lat: -91, lon: 0 }],
    [{ lat: 0, lon: 180.5 }],
    [{ lat: 0, lon: -181 }],
    [{ lat: '47', lon: 19 }],
    [{ lat: 47 }],
    [null],
    [undefined],
  ])('rejects %j', (value) => {
    expect(isValidLatLon(value)).toBe(false);
    expect(() => {
      assertLatLon(value);
    }).toThrow(RouteProgressError);
  });

  it('accepts the WGS84 bounds', () => {
    expect(isValidLatLon({ lat: 90, lon: 180 })).toBe(true);
    expect(isValidLatLon({ lat: -90, lon: -180 })).toBe(true);
  });

  it('uses the INVALID_COORDINATE code', () => {
    try {
      distanceMeters({ lat: Number.NaN, lon: 0 }, ORIGIN);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(RouteProgressError);
      expect((error as RouteProgressError).code).toBe('INVALID_COORDINATE');
    }
  });
});

describe('distance and bearing', () => {
  it('measures one degree of latitude', () => {
    expect(distanceMeters({ lat: 0, lon: 0 }, { lat: 1, lon: 0 })).toBeCloseTo(111_195.08, 1);
  });

  it('measures across the antimeridian the short way', () => {
    const d = distanceMeters({ lat: 0, lon: 179.999 }, { lat: 0, lon: -179.999 });
    expect(d).toBeGreaterThan(200);
    expect(d).toBeLessThan(250);
  });

  it.each([
    [1000, 0, 0],
    [0, 1000, 90],
    [-1000, 0, 180],
    [0, -1000, 270],
  ])('bearing to offset north=%d east=%d is %d°', (n, e, expected) => {
    expect(bearingDeg(ORIGIN, offset(ORIGIN, n, e))).toBeCloseTo(expected, 1);
  });

  it('returns values in [0, 360)', () => {
    const b = bearingDeg(ORIGIN, offset(ORIGIN, 1000, -1));
    expect(b).toBeGreaterThanOrEqual(0);
    expect(b).toBeLessThan(360);
    expect(b).toBeGreaterThan(359);
  });
});

describe('bearingIfMoved (red-light jitter filter)', () => {
  it('returns null below the movement threshold', () => {
    expect(bearingIfMoved(ORIGIN, offset(ORIGIN, 1.5, 1.5))).toBeNull();
    expect(bearingIfMoved(ORIGIN, ORIGIN, 0)).toBeNull();
  });

  it('returns a bearing once the vehicle really moves', () => {
    expect(bearingIfMoved(ORIGIN, offset(ORIGIN, 0, 10))).toBeCloseTo(90, 1);
    expect(bearingIfMoved(ORIGIN, offset(ORIGIN, 0, 10), 15)).toBeNull();
  });

  it('suppresses a stationary GPS wobble sequence entirely', () => {
    const wobble = [
      [0.8, -1.1],
      [-1.4, 0.6],
      [1.9, 0.9],
      [-0.7, -1.8],
      [0.2, 2.1],
    ] as const;
    let prev = ORIGIN;
    for (const [n, e] of wobble) {
      const next = offset(ORIGIN, n, e);
      expect(bearingIfMoved(prev, next, 5)).toBeNull();
      prev = next;
    }
  });

  it('validates minMeters', () => {
    expect(() => bearingIfMoved(ORIGIN, ORIGIN, -1)).toThrow(RouteProgressError);
    expect(() => bearingIfMoved(ORIGIN, ORIGIN, Number.NaN)).toThrow(RouteProgressError);
  });
});

describe('shortestBearingDelta', () => {
  it('crosses north the short way', () => {
    expect(shortestBearingDelta(350, 10)).toBe(20);
    expect(shortestBearingDelta(10, 350)).toBe(-20);
    expect(shortestBearingDelta(359, 1)).toBe(2);
    expect(shortestBearingDelta(1, 359)).toBe(-2);
  });

  it('handles equal, unnormalised and half-turn inputs', () => {
    expect(shortestBearingDelta(90, 90)).toBe(0);
    expect(shortestBearingDelta(90, -270)).toBe(0);
    expect(shortestBearingDelta(720, 30)).toBe(30);
    expect(shortestBearingDelta(0, 180)).toBe(-180);
    expect(shortestBearingDelta(-45, 45)).toBe(90);
  });

  it('always stays within [-180, 180]', () => {
    for (let from = -720; from <= 720; from += 37) {
      for (let to = -720; to <= 720; to += 41) {
        const d = shortestBearingDelta(from, to);
        expect(d).toBeGreaterThanOrEqual(-180);
        expect(d).toBeLessThanOrEqual(180);
        expect(normalizeBearing(from + d)).toBeCloseTo(normalizeBearing(to), 9);
      }
    }
  });

  it('rejects non-finite angles', () => {
    expect(() => shortestBearingDelta(Number.NaN, 0)).toThrow(RouteProgressError);
  });
});

describe('normalizeBearing', () => {
  it('maps into [0, 360)', () => {
    expect(normalizeBearing(-10)).toBe(350);
    expect(normalizeBearing(360)).toBe(0);
    expect(normalizeBearing(725)).toBe(5);
    expect(Object.is(normalizeBearing(-0), 0)).toBe(true);
    expect(Object.is(normalizeBearing(-360), 0)).toBe(true);
  });
});
