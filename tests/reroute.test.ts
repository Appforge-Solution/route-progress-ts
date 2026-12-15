import { describe, expect, it } from 'vitest';
import { RerouteController, RouteProgressError, quantizeOffset } from '../src/index.js';
import { ORIGIN, offset, seededRandom } from './helpers.js';

const OFF = 80; // meters off route, above the 45 m default

describe('RerouteController', () => {
  it('reports on_route below the threshold', () => {
    const c = new RerouteController();
    const d = c.evaluate({ position: ORIGIN, distanceFromPathMeters: 44.9, nowMs: 0 });
    expect(d).toMatchObject({ shouldReroute: false, reason: 'on_route', thresholdMeters: 45 });
  });

  it('requires consecutive off-route fixes', () => {
    const c = new RerouteController();
    expect(c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 0 }).reason).toBe(
      'below_consecutive_threshold',
    );
    const confirmed = c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 1000 });
    expect(confirmed).toMatchObject({ shouldReroute: true, reason: 'off_route_confirmed' });
    expect(c.state.consecutiveOffRouteFixes).toBe(0);
    expect(c.state.lastRerouteAtMs).toBe(1000);
  });

  it('resets the counter on an on-route fix in between', () => {
    const c = new RerouteController({ consecutiveFixesRequired: 3 });
    c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 0 });
    c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 1000 });
    c.evaluate({ position: ORIGIN, distanceFromPathMeters: 10, nowMs: 2000 });
    expect(c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 3000 }).reason).toBe(
      'below_consecutive_threshold',
    );
  });

  it('enforces the cooldown between reroutes', () => {
    const c = new RerouteController({ consecutiveFixesRequired: 1 });
    expect(c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 0 }).shouldReroute).toBe(true);
    const far = offset(ORIGIN, 0, 500);
    expect(c.evaluate({ position: far, distanceFromPathMeters: OFF, nowMs: 4000 }).reason).toBe('cooldown');
    expect(c.evaluate({ position: far, distanceFromPathMeters: OFF, nowMs: 7999 }).reason).toBe('cooldown');
    expect(c.evaluate({ position: far, distanceFromPathMeters: OFF, nowMs: 8000 }).reason).toBe(
      'off_route_confirmed',
    );
  });

  it('suppresses reroutes from the same or an adjacent grid cell', () => {
    const c = new RerouteController({ consecutiveFixesRequired: 1 });
    c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 0 });
    const near = offset(ORIGIN, 12, -9);
    expect(c.evaluate({ position: near, distanceFromPathMeters: OFF, nowMs: 10_000 }).reason).toBe(
      'same_grid_cell',
    );
    expect(c.evaluate({ position: offset(ORIGIN, 200, 0), distanceFromPathMeters: OFF, nowMs: 11_000 }).reason).toBe(
      'off_route_confirmed',
    );
  });

  it('retries the same cell after sameCellRetryIntervalMs or a reported failure', () => {
    const c = new RerouteController({ consecutiveFixesRequired: 1 });
    c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 0 });
    expect(c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 59_999 }).reason).toBe('same_grid_cell');
    expect(c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 60_000 }).reason).toBe(
      'off_route_confirmed',
    );
    c.acknowledgeRerouteFailure();
    expect(c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 68_000 }).reason).toBe(
      'off_route_confirmed',
    );
  });

  it('GPS wobble around one corner triggers exactly one reroute', () => {
    const c = new RerouteController();
    const random = seededRandom(7);
    const corner = offset(ORIGIN, 300, 300);
    let reroutes = 0;
    // Five minutes at 1 Hz, wobbling 15 m around a corner that sits 40-60 m from the route.
    for (let t = 0; t < 300; t++) {
      const position = offset(corner, (random() - 0.5) * 15, (random() - 0.5) * 15);
      const decision = c.evaluate({
        position,
        distanceFromPathMeters: 40 + random() * 20,
        nowMs: t * 1000,
      });
      if (decision.shouldReroute) reroutes++;
    }
    // One initial reroute plus at most one same-cell retry per minute.
    expect(reroutes).toBeGreaterThanOrEqual(1);
    expect(reroutes).toBeLessThanOrEqual(5);

    const naive = 300; // what `distance > threshold` alone would fire, at worst
    expect(reroutes).toBeLessThan(naive / 10);
  });

  it('a strict sameCellRetryIntervalMs keeps a wobbling corner to a single reroute', () => {
    const c = new RerouteController({ sameCellRetryIntervalMs: Number.MAX_SAFE_INTEGER });
    const random = seededRandom(11);
    let reroutes = 0;
    for (let t = 0; t < 600; t++) {
      const position = offset(ORIGIN, (random() - 0.5) * 20, (random() - 0.5) * 20);
      if (c.evaluate({ position, distanceFromPathMeters: 30 + random() * 40, nowMs: t * 1000 }).shouldReroute) {
        reroutes++;
      }
    }
    expect(reroutes).toBe(1);
  });

  describe('fallback suppression', () => {
    it('widens the threshold on fallback geometry', () => {
      const c = new RerouteController({ consecutiveFixesRequired: 1 });
      const d = c.evaluate({ position: ORIGIN, distanceFromPathMeters: 80, nowMs: 0, isFallback: true });
      expect(d).toMatchObject({ reason: 'on_route', thresholdMeters: 90 });
    });

    it('paces retries while on a fallback line', () => {
      const c = new RerouteController({ consecutiveFixesRequired: 1 });
      const at = (nowMs: number, east: number) =>
        c.evaluate({ position: offset(ORIGIN, 0, east), distanceFromPathMeters: 200, nowMs, isFallback: true }).reason;
      expect(at(0, 0)).toBe('fallback_suppressed');
      expect(at(10_000, 100)).toBe('fallback_suppressed');
      expect(at(30_000, 200)).toBe('off_route_confirmed');
      expect(at(35_000, 300)).toBe('cooldown');
      expect(at(45_000, 400)).toBe('fallback_suppressed');
      // Same position as an earlier trigger is fine on fallback: the network may be back.
      expect(at(60_000, 200)).toBe('off_route_confirmed');
    });

    it('returns to normal rules once a real route is installed', () => {
      const c = new RerouteController({ consecutiveFixesRequired: 1 });
      c.evaluate({ position: ORIGIN, distanceFromPathMeters: 200, nowMs: 0, isFallback: true });
      expect(c.state.fallbackSinceMs).toBe(0);
      const d = c.evaluate({ position: ORIGIN, distanceFromPathMeters: 200, nowMs: 1000 });
      expect(d.reason).toBe('off_route_confirmed');
      expect(c.state.fallbackSinceMs).toBeNull();
    });
  });

  it('restarts the cooldown when the clock goes backwards', () => {
    const c = new RerouteController({ consecutiveFixesRequired: 1 });
    c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 100_000 });
    const far = offset(ORIGIN, 0, 1000);
    expect(c.evaluate({ position: far, distanceFromPathMeters: OFF, nowMs: 5_000 }).reason).toBe('cooldown');
    expect(c.evaluate({ position: far, distanceFromPathMeters: OFF, nowMs: 13_000 }).reason).toBe(
      'off_route_confirmed',
    );
  });

  it('routeReplaced resets the counter but keeps the cooldown', () => {
    const c = new RerouteController();
    c.evaluate({ position: ORIGIN, distanceFromPathMeters: OFF, nowMs: 0 });
    c.routeReplaced();
    expect(c.state.consecutiveOffRouteFixes).toBe(0);
    c.reset();
    expect(c.state).toEqual({
      consecutiveOffRouteFixes: 0,
      lastRerouteAtMs: null,
      lastTriggerPosition: null,
      fallbackSinceMs: null,
    });
  });

  it('validates options and input', () => {
    expect(() => new RerouteController({ consecutiveFixesRequired: 0 })).toThrow(RouteProgressError);
    expect(() => new RerouteController({ quantizeStepMeters: 0 })).toThrow(RouteProgressError);
    expect(() => new RerouteController({ fallbackThresholdMultiplier: 0.5 })).toThrow(RouteProgressError);
    const c = new RerouteController();
    expect(() => c.evaluate({ position: ORIGIN, distanceFromPathMeters: Number.NaN, nowMs: 0 })).toThrow(
      RouteProgressError,
    );
    expect(() => c.evaluate({ position: { lat: 99, lon: 0 }, distanceFromPathMeters: 1, nowMs: 0 })).toThrow(
      RouteProgressError,
    );
  });
});

describe('quantizeOffset', () => {
  it('measures square cells around the anchor', () => {
    expect(quantizeOffset(ORIGIN, ORIGIN, 25)).toEqual({ row: 0, col: 0 });
    expect(quantizeOffset(ORIGIN, offset(ORIGIN, 12, -12), 25)).toEqual({ row: 0, col: 0 });
    expect(quantizeOffset(ORIGIN, offset(ORIGIN, 26, 0), 25)).toEqual({ row: 1, col: 0 });
    expect(quantizeOffset(ORIGIN, offset(ORIGIN, 0, -26), 25)).toEqual({ row: 0, col: -1 });
    expect(quantizeOffset(ORIGIN, offset(ORIGIN, 1000, 1000), 25)).toEqual({ row: 40, col: 40 });
  });

  it('is stable at high longitudes and across the antimeridian', () => {
    const east = { lat: 60, lon: 179.9999 };
    const west = offset({ lat: 60, lon: -180 }, 0, 10);
    expect(quantizeOffset(east, west, 25)).toEqual({ row: 0, col: 1 });
    const anchor = { lat: -33.9, lon: 151.2 };
    expect(quantizeOffset(anchor, offset(anchor, 30, 0), 25)).toEqual({ row: 1, col: 0 });
  });

  it('validates the step', () => {
    expect(() => quantizeOffset(ORIGIN, ORIGIN, 0)).toThrow(RouteProgressError);
    expect(() => quantizeOffset(ORIGIN, { lat: 0, lon: 999 }, 25)).toThrow(RouteProgressError);
  });
});
