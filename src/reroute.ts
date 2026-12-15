import { assertFiniteNumber, assertInteger, invalidArgument } from './errors.js';
import { type LatLon, METERS_PER_DEGREE, assertLatLon, freezePoint, wrapLongitudeDelta } from './geo.js';

export type RerouteReason =
  /** Within the off-route threshold; the consecutive counter was reset. */
  | 'on_route'
  /** Off route, but not for enough consecutive fixes yet. */
  | 'below_consecutive_threshold'
  /** Off route and confirmed, but the last reroute was too recent. */
  | 'cooldown'
  /** Off route and confirmed, but within one grid cell of the last reroute position. */
  | 'same_grid_cell'
  /** Off route and confirmed on a straight-line fallback; waiting for the retry interval. */
  | 'fallback_suppressed'
  /** Request a new route now. */
  | 'off_route_confirmed';

export interface RerouteDecision {
  readonly shouldReroute: boolean;
  readonly reason: RerouteReason;
  readonly distanceFromPathMeters: number;
  /** The threshold applied to this fix (larger on fallback geometry). */
  readonly thresholdMeters: number;
  /** Consecutive off-route fixes counted so far (0 after a reroute or an on-route fix). */
  readonly consecutiveOffRouteFixes: number;
}

export interface RerouteControllerOptions {
  /** Distance from the route above which a fix counts as off route. Default 45. */
  readonly offRouteThresholdMeters?: number;
  /** Consecutive off-route fixes needed before rerouting. Default 2. */
  readonly consecutiveFixesRequired?: number;
  /** Minimum time between two reroute requests. Default 8000. */
  readonly minRerouteIntervalMs?: number;
  /** Grid size used to recognise "the same place". Default 25. */
  readonly quantizeStepMeters?: number;
  /**
   * After this long, a reroute from the same grid cell is allowed again (for
   * example when the earlier request failed silently). Default 60000.
   */
  readonly sameCellRetryIntervalMs?: number;
  /** Multiplies the threshold while on fallback geometry. Default 2. */
  readonly fallbackThresholdMultiplier?: number;
  /**
   * On fallback geometry, retry routing at most this often (measured from when
   * the fallback was first seen or from the last reroute). Default 30000.
   */
  readonly fallbackRetryIntervalMs?: number;
}

export interface RerouteInput {
  /** Raw (unsnapped) vehicle position. */
  readonly position: LatLon;
  /** From `nearestOnPath(...).distanceFromPathMeters`. */
  readonly distanceFromPathMeters: number;
  /** Fix time in milliseconds. Any monotonic clock works. */
  readonly nowMs: number;
  /** True while following a straight-line fallback route. */
  readonly isFallback?: boolean;
}

/** Integer cell offset on a grid anchored at a reference position. */
export interface GridCell {
  /** Cells north (+) or south (-) of the anchor cell. */
  readonly row: number;
  /** Cells east (+) or west (-) of the anchor cell. */
  readonly col: number;
}

export interface RerouteControllerState {
  readonly consecutiveOffRouteFixes: number;
  readonly lastRerouteAtMs: number | null;
  /** Position of the last confirmed reroute; the anchor of the suppression grid. */
  readonly lastTriggerPosition: LatLon | null;
  readonly fallbackSinceMs: number | null;
}

/**
 * Quantises `point` onto a grid of `stepMeters` squares centred on `anchor`
 * and returns the integer cell offset. `{ row: 0, col: 0 }` means the point is
 * within half a step of the anchor on both axes.
 *
 * The grid is anchored rather than global, so there is no cell edge running
 * through the anchor for GPS wobble to flap across, cells stay square at every
 * latitude, and the antimeridian is handled.
 */
export function quantizeOffset(anchor: LatLon, point: LatLon, stepMeters: number): GridCell {
  assertLatLon(anchor, 'anchor');
  assertLatLon(point, 'point');
  assertFiniteNumber(stepMeters, 'stepMeters', 0);
  if (stepMeters === 0) throw invalidArgument('stepMeters must be greater than 0');
  const midLat = ((anchor.lat + point.lat) / 2) * (Math.PI / 180);
  const north = (point.lat - anchor.lat) * METERS_PER_DEGREE;
  const east = wrapLongitudeDelta(point.lon - anchor.lon) * METERS_PER_DEGREE * Math.cos(midLat);
  return { row: Math.round(north / stepMeters) || 0, col: Math.round(east / stepMeters) || 0 };
}

/**
 * Deterministic off-route state machine. It decides when a reroute request is
 * justified, so GPS wobble near a route cannot start an endless loop of
 * OSRM/Valhalla calls:
 *
 * 1. Fixes within the threshold are `on_route` and reset the counter.
 * 2. Off-route fixes must repeat `consecutiveFixesRequired` times.
 * 3. Reroutes are spaced by `minRerouteIntervalMs`.
 * 4. On fallback geometry the threshold widens and retries are paced by
 *    `fallbackRetryIntervalMs`.
 * 5. A confirmed fix within one grid cell of the last trigger (a 3x3 block of
 *    `quantizeStepMeters` cells centred on the trigger position, 75 m across
 *    by default) is suppressed until `sameCellRetryIntervalMs` elapses, since
 *    the router would return the same answer.
 *
 * Time comes only from `nowMs`, so tests need no timers.
 */
export class RerouteController {
  readonly #threshold: number;
  readonly #required: number;
  readonly #minInterval: number;
  readonly #step: number;
  readonly #sameCellRetry: number;
  readonly #fallbackMultiplier: number;
  readonly #fallbackRetry: number;

  #consecutive = 0;
  #lastRerouteAt: number | null = null;
  #lastTrigger: LatLon | null = null;
  #fallbackSince: number | null = null;

  constructor(options: RerouteControllerOptions = {}) {
    this.#threshold = options.offRouteThresholdMeters ?? 45;
    this.#required = options.consecutiveFixesRequired ?? 2;
    this.#minInterval = options.minRerouteIntervalMs ?? 8000;
    this.#step = options.quantizeStepMeters ?? 25;
    this.#sameCellRetry = options.sameCellRetryIntervalMs ?? 60_000;
    this.#fallbackMultiplier = options.fallbackThresholdMultiplier ?? 2;
    this.#fallbackRetry = options.fallbackRetryIntervalMs ?? 30_000;
    assertFiniteNumber(this.#threshold, 'offRouteThresholdMeters', 0);
    assertInteger(this.#required, 'consecutiveFixesRequired', 1, 1000);
    assertFiniteNumber(this.#minInterval, 'minRerouteIntervalMs', 0);
    assertFiniteNumber(this.#step, 'quantizeStepMeters', 0);
    if (this.#step === 0) throw invalidArgument('quantizeStepMeters must be greater than 0');
    assertFiniteNumber(this.#sameCellRetry, 'sameCellRetryIntervalMs', 0);
    assertFiniteNumber(this.#fallbackMultiplier, 'fallbackThresholdMultiplier', 1);
    assertFiniteNumber(this.#fallbackRetry, 'fallbackRetryIntervalMs', 0);
  }

  /** The off-route threshold for normal or fallback geometry. */
  thresholdFor(isFallback: boolean): number {
    return isFallback ? this.#threshold * this.#fallbackMultiplier : this.#threshold;
  }

  /** Feeds one fix and returns whether to request a new route. */
  evaluate(input: RerouteInput): RerouteDecision {
    assertLatLon(input.position, 'position');
    assertFiniteNumber(input.distanceFromPathMeters, 'distanceFromPathMeters', 0);
    assertFiniteNumber(input.nowMs, 'nowMs');
    const now = input.nowMs;
    const isFallback = input.isFallback === true;
    const distance = input.distanceFromPathMeters;
    const threshold = this.thresholdFor(isFallback);

    // A clock that moved backwards restarts the cooldown instead of freezing it.
    if (this.#lastRerouteAt !== null && now < this.#lastRerouteAt) this.#lastRerouteAt = now;
    if (isFallback) {
      if (this.#fallbackSince === null || now < this.#fallbackSince) this.#fallbackSince = now;
    } else {
      this.#fallbackSince = null;
    }

    const decide = (reason: RerouteReason): RerouteDecision => ({
      shouldReroute: reason === 'off_route_confirmed',
      reason,
      distanceFromPathMeters: distance,
      thresholdMeters: threshold,
      consecutiveOffRouteFixes: this.#consecutive,
    });

    if (distance <= threshold) {
      this.#consecutive = 0;
      return decide('on_route');
    }

    this.#consecutive = Math.min(this.#consecutive + 1, Number.MAX_SAFE_INTEGER);
    if (this.#consecutive < this.#required) return decide('below_consecutive_threshold');

    const sinceReroute = this.#lastRerouteAt === null ? Number.POSITIVE_INFINITY : now - this.#lastRerouteAt;
    if (sinceReroute < this.#minInterval) return decide('cooldown');

    if (isFallback) {
      const reference = Math.max(this.#lastRerouteAt ?? Number.NEGATIVE_INFINITY, this.#fallbackSince ?? now);
      if (now - reference < this.#fallbackRetry) return decide('fallback_suppressed');
    } else if (this.#lastTrigger !== null && sinceReroute < this.#sameCellRetry) {
      const cell = quantizeOffset(this.#lastTrigger, input.position, this.#step);
      if (Math.abs(cell.row) <= 1 && Math.abs(cell.col) <= 1) return decide('same_grid_cell');
    }

    this.#lastRerouteAt = now;
    this.#lastTrigger = freezePoint(input.position.lat, input.position.lon);
    this.#consecutive = 0;
    return decide('off_route_confirmed');
  }

  /**
   * Call when a new route is installed. Resets the consecutive counter but
   * keeps cooldown and grid memory, so a bad new route cannot cause a burst.
   */
  routeReplaced(): void {
    this.#consecutive = 0;
  }

  /**
   * Call when a reroute request failed. Forgets the trigger position so the next
   * confirmed fix after the cooldown may retry from the same place.
   */
  acknowledgeRerouteFailure(): void {
    this.#lastTrigger = null;
  }

  /** Clears all state. */
  reset(): void {
    this.#consecutive = 0;
    this.#lastRerouteAt = null;
    this.#lastTrigger = null;
    this.#fallbackSince = null;
  }

  get state(): RerouteControllerState {
    return {
      consecutiveOffRouteFixes: this.#consecutive,
      lastRerouteAtMs: this.#lastRerouteAt,
      lastTriggerPosition: this.#lastTrigger,
      fallbackSinceMs: this.#fallbackSince,
    };
  }
}
