import { RouteProgressError, assertFiniteNumber, assertInteger } from './errors.js';
import { type LatLon, freezePoint, haversine, isValidLatLon, rawBearing, shortestBearingDelta } from './geo.js';
import { HeadingSmoother, type HeadingSmootherOptions } from './heading.js';
import {
  type PathLike,
  type PathSnap,
  PreparedPath,
  legAhead,
  preparePath,
  segmentBearing,
  snapWithin,
  splitAtSnap,
} from './path.js';
import { RerouteController, type RerouteControllerOptions, type RerouteDecision } from './reroute.js';

/** One location sample from a device or a trip stream. */
export interface GpsFix {
  readonly lat: number;
  readonly lon: number;
  /**
   * Fix time in milliseconds (device or server clock, but monotonic per trip).
   * Must be within the ECMAScript date range, `|timestampMs| <= 8.64e15`.
   */
  readonly timestampMs: number;
  /** Ground speed reported by the device, m/s. */
  readonly speedMs?: number;
  /** Course over ground reported by the device, degrees from true north. */
  readonly headingDeg?: number;
  /** Horizontal accuracy radius, meters. */
  readonly accuracyMeters?: number;
}

export type FixRejectionReason =
  /** Missing/non-finite fields, coordinates outside WGS84 bounds or a timestamp outside ±8.64e15 ms. */
  | 'invalid_fix'
  /** `accuracyMeters` above `maxAccuracyMeters`. */
  | 'low_accuracy'
  /** Timestamp not after the last accepted fix (duplicate or out of order). */
  | 'stale_timestamp'
  /** Implies a speed above `maxSpeedMs` (GPS teleport). */
  | 'implausible_jump'
  /** No route installed yet. */
  | 'no_route';

export interface RejectedFix {
  readonly accepted: false;
  readonly reason: FixRejectionReason;
  /** The object that was passed to `pushFix`, unchanged. */
  readonly fix: GpsFix;
}

export interface ProgressUpdate {
  readonly accepted: true;
  /** A frozen copy of the fix, read once when `pushFix` was called. */
  readonly fix: GpsFix;
  readonly snap: PathSnap;
  /** Drawn behind the vehicle. Ends exactly at `snap.snappedPoint`. */
  readonly traveled: LatLon[];
  /** Drawn ahead of the vehicle. Starts exactly at `snap.snappedPoint`. */
  readonly remaining: LatLon[];
  /** Smoothed heading in [0, 360), or `null` before the vehicle first moves. */
  readonly headingDeg: number | null;
  /** Unwrapped rotation for animation, or `null` before the vehicle first moves. */
  readonly rotationDeg: number | null;
  /** Smoothed ground speed in m/s, or `null` when unknown. */
  readonly speedMs: number | null;
  readonly distanceFromPathMeters: number;
  readonly remainingDistanceMeters: number;
  readonly progressRatio: number;
  /** Remaining time in seconds, or `null` when neither route duration nor speed is known. */
  readonly etaSeconds: number | null;
  /** `fix.timestampMs + etaSeconds * 1000`, or `null`. */
  readonly etaAtMs: number | null;
  /** On route and within `arrivalRadiusMeters` of the end. Always false on a re-anchoring fix. */
  readonly arrived: boolean;
  readonly reroute: RerouteDecision;
  readonly isFallback: boolean;
  /** Incremented by every `updateRoute`; use it to discard results for an old route. */
  readonly routeRevision: number;
  /**
   * True when this fix re-anchored the GPS baseline after a run of rejected
   * jumps that moved steadily away from where the run started. Route
   * progress on this fix stays inside the snap windows and `arrived`
   * is false.
   */
  readonly reanchored: boolean;
}

export type FixResult = ProgressUpdate | RejectedFix;

export interface RouteProgressTrackerOptions {
  readonly reroute?: RerouteControllerOptions;
  readonly heading?: HeadingSmootherOptions;
  /** Fixes with a larger accuracy radius are rejected. Default 50. */
  readonly maxAccuracyMeters?: number;
  /** Fixes implying a faster speed than this are rejected as teleports. Default 70 (252 km/h). */
  readonly maxSpeedMs?: number;
  /** Distance allowance added to the speed check for GPS noise. Default 25. */
  readonly teleportJitterMeters?: number;
  /**
   * Re-anchoring: when the last this-many rejected jump fixes form a moving
   * track (each one a plausible move from the previous one, with a later
   * timestamp and different coordinates, each one farther from the first,
   * and at least `reanchorMinTravelMeters` between first and last), the last
   * of them is accepted and becomes the new GPS baseline, so one bad fix
   * cannot lock out every later fix. Identical replays, scattered jumps and
   * a cluster that jitters in place never re-anchor. Default 3. With 1, the
   * first jump re-anchors and no movement is required.
   */
  readonly reanchorAfterRejectedFixes?: number;
  /** Net movement a re-anchoring run must show, meters. Default 15. */
  readonly reanchorMinTravelMeters?: number;
  /** Movement required before the heading changes (red-light filter). Default 3. */
  readonly minMoveMeters?: number;
  /** EMA factor for ground speed, in (0, 1]. Default 0.3. */
  readonly speedSmoothing?: number;
  /** Weight of measured speed in the ETA blend, in [0, 1]. Default 0.35. */
  readonly actualSpeedWeight?: number;
  /** Below this smoothed speed the ETA ignores measured speed. Default 1. */
  readonly minSpeedForEtaMs?: number;
  /** Device course is trusted off route above this speed. Default 2. */
  readonly deviceHeadingMinSpeedMs?: number;
  /** Distance from the end that counts as arrived. Default 25. */
  readonly arrivalRadiusMeters?: number;
  /**
   * Time bound of the forward snap window. Each fix may advance progress by
   * at most `lookaheadMeters + lookaheadSpeedMs × seconds since progress last
   * advanced`, and by no more than the displacement bound
   * (`snapMarginMeters`). Default 30.
   */
  readonly lookaheadMeters?: number;
  /** Highest plausible along-route speed used to size the snap window, m/s. Default 50 (180 km/h). */
  readonly lookaheadSpeedMs?: number;
  /**
   * Displacement bound of the forward snap window, for GPS noise. Each fix
   * may advance progress by at most `1.5 × straight-line distance from the
   * route point where progress last advanced + snapMarginMeters`, so a fix
   * that barely moved cannot jump around a U-turn or onto a later pass of a
   * self-crossing road, however long the vehicle stood still. It is also the
   * minimum movement that counts as travelling against the current leg (see
   * the README). Default 20.
   */
  readonly snapMarginMeters?: number;
}

export interface UpdateRouteOptions {
  /** Marks straight-line fallback geometry. Taken from the route object when it has `isFallback`. */
  readonly isFallback?: boolean;
  /** Start progress from this along-route distance instead of 0. */
  readonly initialDistanceAlongMeters?: number;
}

/** A route geometry: points, a prepared path, or an object such as `buildOfflineFallbackPath()`. */
export type RouteInput =
  | PathLike
  | { readonly points: readonly LatLon[]; readonly isFallback?: boolean };

interface JumpCandidate extends LatLon {
  readonly timestampMs: number;
}

interface ActiveRoute {
  readonly path: PreparedPath;
  readonly durationSec: number | null;
  readonly isFallback: boolean;
}

/**
 * Drop-in live progress engine. Feed it the route once and every GPS fix
 * after; each accepted fix returns the zero-gap traveled/remaining split, a
 * smoothed heading, reroute advice and a dynamic ETA.
 *
 * Entirely synchronous and deterministic: time comes from `fix.timestampMs`.
 */
export class RouteProgressTracker {
  readonly #reroute: RerouteController;
  readonly #heading: HeadingSmoother;
  readonly #maxAccuracy: number;
  readonly #maxSpeed: number;
  readonly #jitter: number;
  readonly #reanchorAfter: number;
  readonly #reanchorMinTravel: number;
  readonly #minMove: number;
  readonly #speedAlpha: number;
  readonly #actualWeight: number;
  readonly #minEtaSpeed: number;
  readonly #deviceHeadingMinSpeed: number;
  readonly #arrivalRadius: number;
  readonly #lookahead: number;
  readonly #lookaheadSpeed: number;
  readonly #snapMargin: number;

  #route: ActiveRoute | null = null;
  #revision = 0;
  #lastFix: GpsFix | null = null;
  #lastAlong: number | null = null;
  /** Timestamp of the fix that last advanced `#lastAlong`; `null` when set without a fix. */
  #lastAlongMs: number | null = null;
  /** Route point at `#lastAlong` when a fix last advanced it. */
  #lastAlongPoint: LatLon | null = null;
  #headingAnchor: LatLon | null = null;
  #speed: number | null = null;
  /** The last rejected jump fixes (at most `#reanchorAfter`) that may re-anchor the baseline. */
  #jumpRun: JumpCandidate[] = [];
  /** Timestamp of the latest fix rejected as part of the current jump run (replays included). */
  #jumpRunLastMs: number | null = null;
  /** Consecutive accepted fixes that moved against the current leg. */
  #reverseStreak = 0;
  /** Consecutive accepted fixes that ended off route. */
  #offRouteStreak = 0;
  #lastUpdate: ProgressUpdate | null = null;

  constructor(options: RouteProgressTrackerOptions = {}) {
    this.#reroute = new RerouteController(options.reroute);
    this.#heading = new HeadingSmoother(options.heading);
    this.#maxAccuracy = num(options.maxAccuracyMeters, 50, 'maxAccuracyMeters', 0);
    this.#maxSpeed = num(options.maxSpeedMs, 70, 'maxSpeedMs', 0);
    this.#jitter = num(options.teleportJitterMeters, 25, 'teleportJitterMeters', 0);
    this.#reanchorAfter = options.reanchorAfterRejectedFixes ?? 3;
    assertInteger(this.#reanchorAfter, 'reanchorAfterRejectedFixes', 1, 1000);
    this.#reanchorMinTravel = num(options.reanchorMinTravelMeters, 15, 'reanchorMinTravelMeters', 0);
    this.#minMove = num(options.minMoveMeters, 3, 'minMoveMeters', 0);
    this.#speedAlpha = num(options.speedSmoothing, 0.3, 'speedSmoothing', 0, 1);
    if (this.#speedAlpha === 0) {
      throw new RouteProgressError('INVALID_ARGUMENT', 'speedSmoothing must be greater than 0');
    }
    this.#actualWeight = num(options.actualSpeedWeight, 0.35, 'actualSpeedWeight', 0, 1);
    this.#minEtaSpeed = num(options.minSpeedForEtaMs, 1, 'minSpeedForEtaMs', 0);
    this.#deviceHeadingMinSpeed = num(options.deviceHeadingMinSpeedMs, 2, 'deviceHeadingMinSpeedMs', 0);
    this.#arrivalRadius = num(options.arrivalRadiusMeters, 25, 'arrivalRadiusMeters', 0);
    this.#lookahead = num(options.lookaheadMeters, 30, 'lookaheadMeters', 0);
    this.#lookaheadSpeed = num(options.lookaheadSpeedMs, 50, 'lookaheadSpeedMs', 0);
    this.#snapMargin = num(options.snapMarginMeters, 20, 'snapMarginMeters', 0);
  }

  /**
   * Installs a new route. `totalDurationSec` is the router's duration for the
   * whole route, or `null` when unknown (typical for fallback lines). Heading,
   * speed and the last fix are kept; progress restarts and any pending
   * jump-recovery run is discarded, so jumps seen on the old route cannot
   * re-anchor on the new one.
   */
  updateRoute(route: RouteInput, totalDurationSec: number | null, options: UpdateRouteOptions = {}): void {
    let path: PreparedPath;
    let isFallback = options.isFallback ?? false;
    if (route instanceof PreparedPath || Array.isArray(route)) {
      path = preparePath(route as PathLike);
    } else if (typeof route === 'object' && route !== null && 'points' in route) {
      path = preparePath(route.points);
      if (options.isFallback === undefined && route.isFallback === true) isFallback = true;
    } else {
      throw new RouteProgressError('INVALID_PATH', 'route must be an array of points, a PreparedPath or { points }');
    }
    if (totalDurationSec !== null) assertFiniteNumber(totalDurationSec, 'totalDurationSec', 0);
    let initial: number | null = null;
    if (options.initialDistanceAlongMeters !== undefined) {
      assertFiniteNumber(options.initialDistanceAlongMeters, 'initialDistanceAlongMeters', 0);
      initial = Math.min(options.initialDistanceAlongMeters, path.totalDistanceMeters);
    }
    this.#route = { path, durationSec: totalDurationSec, isFallback };
    this.#revision++;
    this.#lastAlong = initial;
    this.#lastAlongMs = null;
    this.#lastAlongPoint = null;
    this.#resetJumpRecovery();
    this.#lastUpdate = null;
    this.#reroute.routeReplaced();
  }

  /** Removes the route; later fixes are rejected with `no_route` and never prime a re-anchor. */
  clearRoute(): void {
    this.#route = null;
    this.#revision++;
    this.#lastAlong = null;
    this.#lastAlongMs = null;
    this.#lastAlongPoint = null;
    this.#resetJumpRecovery();
    this.#lastUpdate = null;
  }

  /**
   * Processes one GPS fix. Never throws for bad device data; it returns a
   * rejection instead. Every field is read exactly once (a throwing getter
   * makes the fix `invalid_fix`), and the tracker keeps its own frozen copy,
   * so mutating and re-sending the same object is safe.
   */
  pushFix(input: GpsFix): FixResult {
    const reject = (reason: FixRejectionReason): RejectedFix => ({ accepted: false, reason, fix: input });

    const fix = readFix(input);
    if (fix === null) return reject('invalid_fix');
    if (fix.accuracyMeters !== undefined && fix.accuracyMeters > this.#maxAccuracy) return reject('low_accuracy');
    const last = this.#lastFix;
    if (last !== null && fix.timestampMs <= last.timestampMs) return reject('stale_timestamp');

    // Without a route nothing is tracked, so jump evidence is not collected either.
    const route = this.#route;
    if (route === null) return reject('no_route');

    const position = freezePoint(fix.lat, fix.lon);
    let reanchored = false;
    let dtSec = 0;
    let moved = 0;
    if (last !== null) {
      dtSec = (fix.timestampMs - last.timestampMs) / 1000;
      moved = haversine(last, position);
      if (!this.#isPlausibleMove(moved, dtSec) || this.#inJumpBurst(fix, moved)) {
        if (!this.#recordJump(fix)) return reject('implausible_jump');
        reanchored = true;
      }
    }
    this.#jumpRun = [];
    this.#jumpRunLastMs = null;

    // Ground speed: device value when present, else displacement over time.
    const measured =
      fix.speedMs !== undefined ? fix.speedMs : last !== null && !reanchored && dtSec > 0 ? moved / dtSec : null;
    if (reanchored) this.#speed = fix.speedMs ?? null;
    else if (measured !== null) {
      this.#speed = this.#speed === null ? measured : this.#speed + this.#speedAlpha * (measured - this.#speed);
    }

    const threshold = this.#reroute.thresholdFor(route.isFallback);
    const path = route.path;
    const total = path.totalDistanceMeters;
    const snap = this.#snap(path, position, fix, dtSec, threshold, reanchored);
    const onRoute = snap.distanceFromPathMeters <= threshold;
    this.#offRouteStreak = onRoute ? 0 : this.#offRouteStreak + 1;
    if (
      this.#lastAlong === null ||
      (onRoute && (this.#lastAlongMs === null || snap.distanceAlongMeters > this.#lastAlong))
    ) {
      this.#lastAlong = snap.distanceAlongMeters;
      this.#lastAlongMs = fix.timestampMs;
      this.#lastAlongPoint = snap.snappedPoint;
    }

    // Heading: only after real movement; on route follow the road, else the motion.
    if (reanchored) this.#headingAnchor = null;
    let target: number | null = null;
    const anchor = this.#headingAnchor;
    if (anchor === null) {
      this.#headingAnchor = position;
    } else if (haversine(anchor, position) >= Math.max(this.#minMove, Number.MIN_VALUE)) {
      const roadBearing = onRoute ? segmentBearing(path, snap.segmentIndex) : null;
      const speedForCourse = fix.speedMs ?? this.#speed ?? 0;
      if (roadBearing !== null) target = roadBearing;
      else if (fix.headingDeg !== undefined && speedForCourse >= this.#deviceHeadingMinSpeed) target = fix.headingDeg;
      else target = rawBearing(anchor, position);
      this.#headingAnchor = position;
    }
    const heading = this.#heading.update(target, last !== null ? fix.timestampMs - last.timestampMs : undefined);

    const reroute = this.#reroute.evaluate({
      position,
      distanceFromPathMeters: snap.distanceFromPathMeters,
      nowMs: fix.timestampMs,
      isFallback: route.isFallback,
    });

    const remaining = snap.remainingDistanceMeters;
    const arrived = onRoute && !reanchored && remaining <= this.#arrivalRadius;
    const etaSeconds = arrived ? 0 : this.#eta(route, remaining, total);
    const split = splitAtSnap(path, snap);
    this.#lastFix = fix;

    const update: ProgressUpdate = {
      accepted: true,
      fix,
      snap,
      traveled: split.traveled,
      remaining: split.remaining,
      headingDeg: heading?.headingDeg ?? null,
      rotationDeg: heading?.rotationDeg ?? null,
      speedMs: this.#speed,
      distanceFromPathMeters: snap.distanceFromPathMeters,
      remainingDistanceMeters: remaining,
      progressRatio: snap.progressRatio,
      etaSeconds,
      etaAtMs: etaSeconds === null ? null : fix.timestampMs + etaSeconds * 1000,
      arrived,
      reroute,
      isFallback: route.isFallback,
      routeRevision: this.#revision,
      reanchored,
    };
    this.#lastUpdate = update;
    return update;
  }

  /**
   * Loop-safe snap. Progress only moves forward, and by no more than every
   * bound allows: the time bound (how far the vehicle could have driven since
   * progress last advanced), the displacement bound (how far it actually
   * moved from the route point where progress last advanced) and the next
   * U-turn of the route (a segment pointing back against the leg ahead of
   * progress). Progress passes that apex by up to `snapMarginMeters` when the
   * smoothed speed since the last fix covers the drive round it. Going further
   * needs sustained evidence: two fixes in a row moving against that leg (a
   * U-turn whose apex had no fix), or two fixes in a row off route (a
   * shortcut past a loop).
   */
  #snap(
    path: PreparedPath,
    position: LatLon,
    fix: GpsFix,
    dtSec: number,
    threshold: number,
    reanchored: boolean,
  ): PathSnap {
    const total = path.totalDistanceMeters;
    const minAlong = this.#lastAlong ?? 0;
    const leftAt = this.#lastAlongPoint;
    if (this.#lastAlong === null || this.#lastAlongMs === null || leftAt === null) {
      this.#reverseStreak = 0;
      return snapWithin(path, position, minAlong, total);
    }
    const elapsedSec = (fix.timestampMs - this.#lastAlongMs) / 1000;
    const timeWindow = this.#lookahead + this.#lookaheadSpeed * elapsedSec;
    const displacement = haversine(leftAt, position);
    const displacementWindow = SNAP_DISPLACEMENT_FACTOR * displacement + this.#snapMargin;
    const timeEnd = Math.min(total, minAlong + timeWindow);
    const conservativeEnd = Math.min(timeEnd, minAlong + displacementWindow);
    const leg = legAhead(path, minAlong, conservativeEnd, REVERSE_MIN_DEG);
    let snap = snapWithin(path, position, minAlong, Math.min(conservativeEnd, leg.reversalAt));
    if (!reanchored && leg.reversalAt < conservativeEnd) {
      // Driving round the apex since the last fix: the measured speed must cover the path.
      const past = snapWithin(path, position, minAlong, Math.min(conservativeEnd, leg.reversalAt + this.#snapMargin));
      const reach = SNAP_DISPLACEMENT_FACTOR * (this.#speed ?? 0) * dtSec;
      if (
        past.distanceAlongMeters > leg.reversalAt &&
        past.distanceAlongMeters - minAlong <= reach &&
        past.distanceFromPathMeters < snap.distanceFromPathMeters
      ) {
        snap = past;
      }
    }
    if (reanchored) {
      this.#reverseStreak = 0;
      return snap;
    }

    // U-turn whose apex had no fix: the vehicle keeps moving away from the
    // progress point against the leg ahead. Join a later leg that runs the way it moves.
    const evidence = Math.max(this.#snapMargin, fix.accuracyMeters ?? 0);
    const legBearing = leg.bearing;
    const motion = displacement >= evidence && displacement > 0 ? rawBearing(leftAt, position) : null;
    const reversing =
      motion !== null && legBearing !== null && Math.abs(shortestBearingDelta(legBearing, motion)) > REVERSE_MIN_DEG;
    this.#reverseStreak = reversing ? this.#reverseStreak + 1 : 0;
    if (reversing && motion !== null && this.#reverseStreak >= SUSTAINED_FIXES) {
      const along = (i: number): boolean => {
        const b = segmentBearing(path, i);
        return b !== null && Math.abs(shortestBearingDelta(b, motion)) < ALONG_MAX_DEG;
      };
      const later = snapWithin(path, position, minAlong, timeEnd, along);
      if (
        along(later.segmentIndex) &&
        later.distanceFromPathMeters <= threshold &&
        later.distanceFromPathMeters < snap.distanceFromPathMeters
      ) {
        this.#reverseStreak = 0;
        return later;
      }
    }

    if (snap.distanceFromPathMeters > threshold && this.#offRouteStreak >= SUSTAINED_FIXES - 1) {
      // Shortcut onto a later part of the route (e.g. skipping a loop): allowed
      // after a sustained off-route stretch, and only when the joined point is a
      // plausible straight-line drive from where progress last advanced.
      const ahead = snapWithin(path, position, minAlong, total);
      if (
        ahead.distanceFromPathMeters <= threshold &&
        this.#isPlausibleMove(haversine(leftAt, ahead.snappedPoint), elapsedSec)
      ) {
        snap = ahead;
      }
    }
    return snap;
  }

  #isPlausibleMove(meters: number, dtSec: number): boolean {
    return meters <= this.#maxSpeed * dtSec + this.#jitter;
  }

  /**
   * True while a fix sits on a recently rejected jump: close to the latest
   * jump candidate (and closer to it than to the GPS baseline). Such a fix
   * is judged as part of the jump run even when enough time has passed for
   * the jump to look like a plausible drive from the baseline, so a frozen or
   * jittering teleport cannot be waited out.
   */
  #inJumpBurst(fix: GpsFix, movedFromBaseline: number): boolean {
    const prev = this.#jumpRun.at(-1);
    const lastMs = this.#jumpRunLastMs;
    if (prev === undefined || lastMs === null) return false;
    if (fix.timestampMs - lastMs > JUMP_RUN_TTL_MS) return false;
    const fromJump = haversine(prev, fix);
    return fromJump <= Math.max(this.#jitter, this.#reanchorMinTravel) && fromJump < movedFromBaseline;
  }

  /**
   * Adds a rejected jump to the candidate run. Returns true when the run is
   * long enough and moves steadily enough to re-anchor on this fix.
   */
  #recordJump(fix: GpsFix): boolean {
    const lastMs = this.#jumpRunLastMs;
    if (lastMs !== null && fix.timestampMs - lastMs > JUMP_RUN_TTL_MS) this.#jumpRun = []; // stale evidence
    const prev = this.#jumpRun.at(-1);
    if (prev !== undefined) {
      if (fix.timestampMs <= prev.timestampMs) return false; // replayed or out-of-order candidate
      this.#jumpRunLastMs = fix.timestampMs;
      if (fix.lat === prev.lat && fix.lon === prev.lon) return false; // frozen coordinate replay
      const dt = (fix.timestampMs - prev.timestampMs) / 1000;
      if (!this.#isPlausibleMove(haversine(prev, fix), dt)) this.#jumpRun = []; // scattered: restart the run
    }
    this.#jumpRunLastMs = fix.timestampMs;
    this.#jumpRun.push(Object.freeze({ lat: fix.lat, lon: fix.lon, timestampMs: fix.timestampMs }));
    if (this.#jumpRun.length > this.#reanchorAfter) this.#jumpRun.shift();
    return this.#jumpRun.length >= this.#reanchorAfter && this.#runIsMoving();
  }

  /** Each candidate farther from the first one, and enough net travel: not a cluster jittering in place. */
  #runIsMoving(): boolean {
    const run = this.#jumpRun;
    const first = run[0];
    if (first === undefined || run.length < 2) return true;
    let previous = 0;
    for (let i = 1; i < run.length; i++) {
      const candidate = run[i];
      if (candidate === undefined) return false;
      const d = haversine(first, candidate);
      if (d <= previous) return false;
      previous = d;
    }
    return previous >= this.#reanchorMinTravel;
  }

  #resetJumpRecovery(): void {
    this.#jumpRun = [];
    this.#jumpRunLastMs = null;
    this.#reverseStreak = 0;
    this.#offRouteStreak = 0;
  }

  #eta(route: ActiveRoute, remaining: number, total: number): number | null {
    let byRoute: number | null = null;
    if (route.durationSec !== null) byRoute = total > 0 ? (route.durationSec * remaining) / total : 0;
    const speed = this.#speed;
    const bySpeed = speed !== null && speed >= this.#minEtaSpeed && speed > 0 ? remaining / speed : null;
    if (byRoute !== null && bySpeed !== null) {
      return (1 - this.#actualWeight) * byRoute + this.#actualWeight * bySpeed;
    }
    return byRoute ?? bySpeed;
  }

  /** The reroute state machine, e.g. to call `acknowledgeRerouteFailure()`. */
  get rerouteController(): RerouteController {
    return this.#reroute;
  }

  get route(): PreparedPath | null {
    return this.#route?.path ?? null;
  }

  get isFallback(): boolean {
    return this.#route?.isFallback ?? false;
  }

  get routeRevision(): number {
    return this.#revision;
  }

  get lastUpdate(): ProgressUpdate | null {
    return this.#lastUpdate;
  }

  /** Clears route, fix history, heading, speed and reroute state. */
  reset(): void {
    this.#route = null;
    this.#revision++;
    this.#lastFix = null;
    this.#lastAlong = null;
    this.#lastAlongMs = null;
    this.#lastAlongPoint = null;
    this.#headingAnchor = null;
    this.#speed = null;
    this.#resetJumpRecovery();
    this.#lastUpdate = null;
    this.#heading.reset();
    this.#reroute.reset();
  }
}

/** ECMAScript date range: keeps timestamp differences finite. */
const MAX_TIMESTAMP_MS = 8.64e15;
/** Route distance allowed per meter of straight-line displacement (curves, GPS noise). */
const SNAP_DISPLACEMENT_FACTOR = 1.5;
/** Consecutive fixes needed before progress may leave the snap window. */
const SUSTAINED_FIXES = 2;
/** Motion this far from the leg's bearing counts as travelling against it. */
const REVERSE_MIN_DEG = 120;
/** A later leg must run within this angle of the motion to be joined. */
const ALONG_MAX_DEG = 60;
/** A jump run with no new rejected fix for this long is forgotten. */
const JUMP_RUN_TTL_MS = 30_000;

function num(value: number | undefined, fallback: number, name: string, min: number, max?: number): number {
  const v = value ?? fallback;
  assertFiniteNumber(v, name, min, max);
  return v;
}

/**
 * Reads every field once inside `try` (getters and proxies included),
 * validates the copy and returns it frozen, or `null` when invalid.
 */
function readFix(input: unknown): GpsFix | null {
  if (typeof input !== 'object' || input === null) return null;
  let lat: unknown;
  let lon: unknown;
  let timestampMs: unknown;
  let speedMs: unknown;
  let headingDeg: unknown;
  let accuracyMeters: unknown;
  try {
    const f = input as Partial<Record<keyof GpsFix, unknown>>;
    lat = f.lat;
    lon = f.lon;
    timestampMs = f.timestampMs;
    speedMs = f.speedMs;
    headingDeg = f.headingDeg;
    accuracyMeters = f.accuracyMeters;
  } catch {
    return null;
  }
  const copy: Record<string, unknown> = { lat, lon, timestampMs };
  if (speedMs !== undefined) copy['speedMs'] = speedMs;
  if (headingDeg !== undefined) copy['headingDeg'] = headingDeg;
  if (accuracyMeters !== undefined) copy['accuracyMeters'] = accuracyMeters;
  return isPlausibleFix(copy) ? Object.freeze(copy) : null;
}

function isPlausibleFix(fix: unknown): fix is GpsFix {
  if (!isValidLatLon(fix)) return false;
  const f = fix as Partial<Record<keyof GpsFix, unknown>>;
  if (typeof f.timestampMs !== 'number' || !(Math.abs(f.timestampMs) <= MAX_TIMESTAMP_MS)) return false;
  const optionalNonNegative = (v: unknown): boolean =>
    v === undefined || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (!optionalNonNegative(f.speedMs) || !optionalNonNegative(f.accuracyMeters)) return false;
  return f.headingDeg === undefined || (typeof f.headingDeg === 'number' && Number.isFinite(f.headingDeg));
}
