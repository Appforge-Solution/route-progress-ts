import { RouteProgressError, assertFiniteNumber, assertInteger } from './errors.js';
import {
  EARTH_RADIUS_METERS,
  type LatLon,
  type Vec3,
  assertLatLon,
  freezePoint,
  fromVector,
  haversine,
  intermediatePoint,
  rawBearing,
  shortestBearingDelta,
  tangentToward,
  toVector,
} from './geo.js';

/** @internal Unit vectors of every vertex, `[x0, y0, z0, x1, ...]`. Never exposed. */
const UNIT_VECTORS = new WeakMap<PreparedPath, Float64Array>();

function unitVectors(prepared: PreparedPath): Float64Array {
  const v = UNIT_VECTORS.get(prepared);
  if (v === undefined) throw new RouteProgressError('INVALID_PATH', 'path was not built by preparePath()');
  return v;
}

/**
 * A validated, immutable route polyline with cumulative distances. Build one
 * with {@link preparePath} when you snap many fixes against the same route:
 * raw arrays are validated and measured on every call.
 */
export class PreparedPath {
  /** Frozen copies of the input points. */
  readonly points: readonly LatLon[];
  /**
   * `cumulativeMeters[i]` is the along-path distance of `points[i]`. Frozen:
   * writes throw instead of silently corrupting later snaps.
   */
  readonly cumulativeMeters: readonly number[];
  readonly totalDistanceMeters: number;

  constructor(points: readonly LatLon[]) {
    if (!Array.isArray(points)) {
      throw new RouteProgressError('INVALID_PATH', 'path must be an array of { lat, lon } points');
    }
    if (points.length === 0) {
      throw new RouteProgressError('INVALID_PATH', 'path must contain at least one point');
    }
    const copy: LatLon[] = [];
    for (let i = 0; i < points.length; i++) {
      const p: unknown = points[i];
      assertLatLon(p, `path[${String(i)}]`);
      copy.push(freezePoint(p.lat, p.lon));
    }
    const cumulative: number[] = [0];
    for (let i = 1; i < copy.length; i++) {
      cumulative.push((cumulative[i - 1] ?? 0) + haversine(pointAt(copy, i - 1), pointAt(copy, i)));
    }
    const vectors = new Float64Array(copy.length * 3);
    for (let i = 0; i < copy.length; i++) vectors.set(toVector(pointAt(copy, i)), i * 3);
    this.points = Object.freeze(copy);
    this.cumulativeMeters = Object.freeze(cumulative);
    this.totalDistanceMeters = cumulative[copy.length - 1] ?? 0;
    UNIT_VECTORS.set(this, vectors);
    Object.freeze(this);
  }

  /** Length of segment `i` (from `points[i]` to `points[i + 1]`) in meters. */
  segmentLengthMeters(i: number): number {
    return (this.cumulativeMeters[i + 1] ?? 0) - (this.cumulativeMeters[i] ?? 0);
  }
}

/** Anything accepted as a route geometry. */
export type PathLike = readonly LatLon[] | PreparedPath;

/** Validates and measures a path once so it can be reused for many snaps. */
export function preparePath(path: PathLike): PreparedPath {
  return path instanceof PreparedPath ? path : new PreparedPath(path);
}

/** @internal Indexed access for arrays whose bounds were already checked. */
function pointAt(points: readonly LatLon[], i: number): LatLon {
  const p = points[i];
  if (p === undefined) throw new RouteProgressError('INVALID_PATH', `missing point ${String(i)}`);
  return p;
}

export interface NearestOnPathOptions {
  /**
   * Forward-progress bias. Segments (or parts of them) before this along-path
   * distance are ignored, so on loops, cloverleafs and U-turns the snap never
   * jumps back to an earlier pass over the same road. Pass the previous fix's
   * `distanceAlongMeters`.
   */
  readonly minDistanceAlongMeters?: number;
  /**
   * Look-ahead window. Parts of the path beyond this along-path distance are
   * ignored, so the snap cannot jump forward to a later pass over the same
   * intersection. `Infinity` disables the window.
   */
  readonly maxDistanceAlongMeters?: number;
}

/** Result of projecting a point onto a path. All distances are meters. */
export interface PathSnap {
  /** Closest point on the path (frozen). */
  readonly snappedPoint: LatLon;
  /** Index of the segment `points[i] -> points[i + 1]` containing the snap. */
  readonly segmentIndex: number;
  /** Position within that segment, 0 at `points[i]` and 1 at `points[i + 1]`. */
  readonly segmentT: number;
  readonly distanceFromPathMeters: number;
  readonly distanceAlongMeters: number;
  readonly totalDistanceMeters: number;
  readonly remainingDistanceMeters: number;
  /** `distanceAlong / total` in [0, 1]; 1 for a zero-length path. */
  readonly progressRatio: number;
}

const TIE_EPSILON_M2 = 1e-6;

/**
 * Projects `point` onto the closest segment of `path`.
 *
 * Segments are great-circle arcs: the point is projected onto each arc with
 * 3D unit vectors, so the result is exact on the sphere at any latitude
 * (including near the poles) and across the antimeridian, and along-path
 * distances agree with the haversine segment lengths. Ties go to the earliest
 * segment.
 */
export function nearestOnPath(
  path: PathLike,
  point: LatLon,
  options: NearestOnPathOptions = {},
): PathSnap {
  const prepared = preparePath(path);
  assertLatLon(point, 'point');
  const total = prepared.totalDistanceMeters;
  let min = 0;
  let max = total;
  if (options.minDistanceAlongMeters !== undefined) {
    assertFiniteNumber(options.minDistanceAlongMeters, 'minDistanceAlongMeters');
    min = clamp(options.minDistanceAlongMeters, 0, total);
  }
  if (options.maxDistanceAlongMeters !== undefined) {
    const m = options.maxDistanceAlongMeters;
    if (typeof m !== 'number' || Number.isNaN(m)) {
      throw new RouteProgressError('INVALID_ARGUMENT', 'maxDistanceAlongMeters must be a number');
    }
    max = clamp(m, min, total);
  }
  return snapWithin(prepared, point, min, Math.max(min, max));
}

/**
 * @internal Core projection over a validated path and a validated point.
 * `acceptSegment`, when given, skips segments it returns false for.
 */
export function snapWithin(
  prepared: PreparedPath,
  point: LatLon,
  minAlong: number,
  maxAlong: number,
  acceptSegment?: (segmentIndex: number) => boolean,
): PathSnap {
  const { points, cumulativeMeters: cum } = prepared;
  const total = prepared.totalDistanceMeters;

  if (points.length === 1) {
    const only = pointAt(points, 0);
    return makeSnap(prepared, only, 0, 0, haversine(point, only), 0);
  }

  const vec = unitVectors(prepared);
  const [px, py, pz] = toVector(point);

  let bestIndex = -1;
  let bestT = 0;
  let bestD2 = Number.POSITIVE_INFINITY;

  for (let i = 0; i < points.length - 1; i++) {
    const start = cum[i] ?? 0;
    const end = cum[i + 1] ?? 0;
    if (end < minAlong) continue;
    if (start > maxAlong) break;
    if (acceptSegment !== undefined && !acceptSegment(i)) continue;
    const len = end - start;
    const tLow = len > 0 ? Math.max(0, (minAlong - start) / len) : 0;
    const tHigh = len > 0 ? Math.min(1, (maxAlong - start) / len) : 1;
    if (tLow > tHigh) continue;

    const t = projectOnArc(vec, i, px, py, pz, tLow, tHigh);
    const q = arcVector(vec, i, t);
    const d = angleBetween(px, py, pz, q[0], q[1], q[2]) * EARTH_RADIUS_METERS;
    const d2 = d * d;
    if (d2 < bestD2 - TIE_EPSILON_M2) {
      bestD2 = d2;
      bestIndex = i;
      bestT = t;
    }
  }

  if (bestIndex < 0) {
    // Window collapsed onto a single along-path position (e.g. min === max === total).
    const at = locateAlong(prepared, minAlong);
    const snapped = pointOnSegment(prepared, at.segmentIndex, at.segmentT);
    return makeSnap(prepared, snapped, at.segmentIndex, at.segmentT, haversine(point, snapped), minAlong);
  }

  const snapped = pointOnSegment(prepared, bestIndex, bestT);
  const along = clamp(
    (cum[bestIndex] ?? 0) + bestT * prepared.segmentLengthMeters(bestIndex),
    minAlong,
    Math.min(maxAlong, total),
  );
  return makeSnap(prepared, snapped, bestIndex, bestT, haversine(point, snapped), along);
}

function makeSnap(
  prepared: PreparedPath,
  snappedPoint: LatLon,
  segmentIndex: number,
  segmentT: number,
  distanceFromPathMeters: number,
  distanceAlongMeters: number,
): PathSnap {
  const total = prepared.totalDistanceMeters;
  const remaining = Math.max(0, total - distanceAlongMeters);
  return Object.freeze({
    snappedPoint,
    segmentIndex,
    segmentT,
    distanceFromPathMeters,
    distanceAlongMeters,
    totalDistanceMeters: total,
    remainingDistanceMeters: remaining,
    progressRatio: total > 0 ? clamp(distanceAlongMeters / total, 0, 1) : 1,
  });
}

/**
 * @internal Point at arc fraction `t` of segment `i` (great-circle slerp);
 * exact vertex copies at t = 0 and t = 1.
 */
function pointOnSegment(prepared: PreparedPath, i: number, t: number): LatLon {
  const { points } = prepared;
  const a = pointAt(points, i);
  if (points.length === 1 || t <= 0) return a;
  const b = pointAt(points, i + 1);
  if (t >= 1) return b;
  const q = arcVector(unitVectors(prepared), i, t);
  return fromVector(q[0], q[1], q[2]);
}

function vertex(vec: Float64Array, i: number): Vec3 {
  const k = i * 3;
  return [vec[k] ?? 0, vec[k + 1] ?? 0, vec[k + 2] ?? 0];
}

function angleBetween(ax: number, ay: number, az: number, bx: number, by: number, bz: number): number {
  const cx = ay * bz - az * by;
  const cy = az * bx - ax * bz;
  const cz = ax * by - ay * bx;
  return Math.atan2(Math.sqrt(cx * cx + cy * cy + cz * cz), ax * bx + ay * by + az * bz);
}

/** Arc geometry of segment `i`: start `a`, unit tangent `u` toward `b`, and arc angle `omega`. */
function arcFrame(vec: Float64Array, i: number): { a: Vec3; u: Vec3; omega: number } {
  const a = vertex(vec, i);
  const b = vertex(vec, i + 1);
  const omega = angleBetween(a[0], a[1], a[2], b[0], b[1], b[2]);
  return { a, u: omega === 0 ? a : tangentToward(a, b), omega };
}

/** @internal Unit vector at arc fraction `t` of segment `i`. */
function arcVector(vec: Float64Array, i: number, t: number): Vec3 {
  const { a, u, omega } = arcFrame(vec, i);
  if (omega === 0 || t <= 0) return a;
  const theta = t * omega;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  return [c * a[0] + s * u[0], c * a[1] + s * u[1], c * a[2] + s * u[2]];
}

/**
 * @internal Arc fraction in [tLow, tHigh] of the point on segment `i` closest
 * to `(px, py, pz)`. Distance to a great circle grows monotonically with the
 * angular offset from the foot of the perpendicular, so the answer is that
 * foot, or whichever window end is angularly nearer to it.
 */
function projectOnArc(
  vec: Float64Array,
  i: number,
  px: number,
  py: number,
  pz: number,
  tLow: number,
  tHigh: number,
): number {
  const { a, u, omega } = arcFrame(vec, i);
  if (omega === 0) return tLow;
  // Coordinates of p in the arc's plane: along a and along the tangent u.
  const ca = px * a[0] + py * a[1] + pz * a[2];
  const cu = px * u[0] + py * u[1] + pz * u[2];
  if (ca === 0 && cu === 0) return tLow; // p is a pole of the arc: every point is equidistant.
  const foot = Math.atan2(cu, ca); // in (-π, π]
  const lo = tLow * omega;
  const hi = tHigh * omega;
  if (foot >= lo && foot <= hi) return foot / omega;
  // Pick the window end with the smaller wrapped angular distance to the foot.
  const wrapped = (x: number): number => {
    const r = Math.abs(x) % (2 * Math.PI);
    return r > Math.PI ? 2 * Math.PI - r : r;
  };
  return wrapped(lo - foot) <= wrapped(hi - foot) ? tLow : tHigh;
}

/** @internal Segment index and fraction for an along-path distance already clamped to [0, total]. */
function locateAlong(
  prepared: PreparedPath,
  distance: number,
): { segmentIndex: number; segmentT: number } {
  const { points, cumulativeMeters: cum } = prepared;
  if (points.length === 1) return { segmentIndex: 0, segmentT: 0 };
  // Largest i in [0, n - 2] with cum[i] <= distance.
  let lo = 0;
  let hi = points.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if ((cum[mid] ?? 0) <= distance) lo = mid;
    else hi = mid - 1;
  }
  // Skip zero-length segments forward so t is meaningful.
  const len = prepared.segmentLengthMeters(lo);
  const t = len > 0 ? clamp((distance - (cum[lo] ?? 0)) / len, 0, 1) : distance >= (cum[lo] ?? 0) ? 1 : 0;
  return { segmentIndex: lo, segmentT: t };
}

/** Result of {@link splitPathAtPoint} and {@link splitPathAtDistance}. */
export interface PathSplit {
  /** Path start up to and including the snapped point. Always at least 2 points. */
  readonly traveled: LatLon[];
  /** The snapped point through the path end. Always at least 2 points. */
  readonly remaining: LatLon[];
  readonly snap: PathSnap;
}

/**
 * Splits a route into `traveled` and `remaining` polylines that meet exactly
 * under the vehicle marker: `traveled.at(-1)` and `remaining[0]` are the same
 * frozen object as `snap.snappedPoint`, so the two map layers never leave a gap
 * or overlap. Vertices that coincide with the snap are not duplicated. Each
 * array has at least two points (the snap is repeated at the very start or end
 * of the route) so both are always valid GeoJSON LineStrings.
 */
export function splitPathAtPoint(
  path: PathLike,
  point: LatLon,
  options: NearestOnPathOptions = {},
): PathSplit {
  const prepared = preparePath(path);
  const snap = nearestOnPath(prepared, point, options);
  return splitAtSnap(prepared, snap);
}

/** Splits a route at an along-path distance (clamped to the route). */
export function splitPathAtDistance(path: PathLike, distanceMeters: number): PathSplit {
  const prepared = preparePath(path);
  const at = interpolateAlong(prepared, distanceMeters);
  const snap = makeSnap(prepared, at.point, at.segmentIndex, at.segmentT, 0, at.distanceAlongMeters);
  return splitAtSnap(prepared, snap);
}

/** @internal Builds the zero-gap split for a snap computed against `prepared`. */
export function splitAtSnap(prepared: PreparedPath, snap: PathSnap): PathSplit {
  const { points } = prepared;
  const s = snap.snappedPoint;
  const i = snap.segmentIndex;
  const traveled: LatLon[] = [];
  for (let k = 0; k <= i && k < points.length; k++) traveled.push(pointAt(points, k));
  const lastTraveled = traveled.at(-1);
  if (lastTraveled !== undefined && samePosition(lastTraveled, s)) traveled.pop();
  traveled.push(s);
  if (traveled.length < 2) traveled.unshift(s);

  const remaining: LatLon[] = [s];
  for (let k = i + 1; k < points.length; k++) {
    const p = pointAt(points, k);
    if (remaining.length === 1 && samePosition(p, s)) continue;
    remaining.push(p);
  }
  if (remaining.length < 2) remaining.push(s);

  return Object.freeze({ traveled, remaining, snap });
}

function samePosition(a: LatLon, b: LatLon): boolean {
  return a === b || (a.lat === b.lat && a.lon === b.lon);
}

/** Result of {@link interpolateAlong}. */
export interface AlongPoint {
  readonly point: LatLon;
  readonly segmentIndex: number;
  readonly segmentT: number;
  /** The requested distance after clamping to [0, total]. */
  readonly distanceAlongMeters: number;
  /** Bearing of the containing segment, or `null` for a zero-length segment. */
  readonly segmentBearingDeg: number | null;
}

/**
 * Position at `distanceMeters` along the route, clamped to [0, total]. Use it
 * for dead reckoning between fixes or to animate a marker along the road
 * instead of cutting corners in a straight line.
 */
export function interpolateAlong(path: PathLike, distanceMeters: number): AlongPoint {
  const prepared = preparePath(path);
  assertFiniteNumber(distanceMeters, 'distanceMeters');
  const d = clamp(distanceMeters, 0, prepared.totalDistanceMeters);
  const at = locateAlong(prepared, d);
  return Object.freeze({
    point: pointOnSegment(prepared, at.segmentIndex, at.segmentT),
    segmentIndex: at.segmentIndex,
    segmentT: at.segmentT,
    distanceAlongMeters: d,
    segmentBearingDeg: segmentBearing(prepared, at.segmentIndex),
  });
}

/** @internal Bearing of segment `i`, or `null` when it has zero length or does not exist. */
export function segmentBearing(prepared: PreparedPath, i: number): number | null {
  const a = prepared.points[i];
  const b = prepared.points[i + 1];
  if (a === undefined || b === undefined) return null;
  if (prepared.segmentLengthMeters(i) <= 0) return null;
  return rawBearing(a, b);
}

const VERTEX_TOLERANCE_METERS = 1;

/**
 * @internal The leg ahead of `fromAlong` and where the route first turns
 * back on it. `bearing` is the direction of the first non-empty segment at or
 * after `fromAlong`, or after the vertex when `fromAlong` is within 1 m of
 * it (`null` when there is none). `reversalAt` is the start of
 * the first later segment that points more than `maxTurnDeg` away from that
 * direction, scanning segments that start before `toAlong`; `Infinity` when
 * there is none.
 */
export function legAhead(
  prepared: PreparedPath,
  fromAlong: number,
  toAlong: number,
  maxTurnDeg: number,
): { readonly bearing: number | null; readonly reversalAt: number } {
  const cum = prepared.cumulativeMeters;
  const last = prepared.points.length - 2;
  let i = locateAlong(prepared, fromAlong).segmentIndex;
  // Within a meter of a vertex counts as on it: the leg ahead is the next one.
  if (i < last && (cum[i + 1] ?? 0) - fromAlong <= VERTEX_TOLERANCE_METERS) i++;
  let bearing: number | null = null;
  for (; i <= last; i++) {
    bearing = segmentBearing(prepared, i);
    if (bearing !== null) break;
  }
  if (bearing === null) return { bearing: null, reversalAt: Number.POSITIVE_INFINITY };
  for (let j = i + 1; j <= last; j++) {
    const start = cum[j] ?? 0;
    if (start >= toAlong) break;
    const b = segmentBearing(prepared, j);
    if (b !== null && Math.abs(shortestBearingDelta(bearing, b)) > maxTurnDeg) return { bearing, reversalAt: start };
  }
  return { bearing, reversalAt: Number.POSITIVE_INFINITY };
}

/** A straight-line route used while the routing service is unreachable. */
export interface FallbackRoute {
  readonly points: LatLon[];
  /** Provenance marker: this geometry is not a road route. */
  readonly isFallback: true;
  readonly totalDistanceMeters: number;
}

/**
 * Builds a great-circle straight line from `origin` to `destination` with
 * `steps` segments, tagged `isFallback: true`. Intermediate vertices keep
 * snapping accurate on long lines. `RerouteController` and
 * `RouteProgressTracker` relax off-route detection on fallback geometry, since
 * a car on real roads is expected to stray from a straight line.
 */
export function buildOfflineFallbackPath(
  origin: LatLon,
  destination: LatLon,
  steps = 16,
): FallbackRoute {
  assertLatLon(origin, 'origin');
  assertLatLon(destination, 'destination');
  assertInteger(steps, 'steps', 1, 10_000);
  const points: LatLon[] = [freezePoint(origin.lat, origin.lon)];
  for (let k = 1; k < steps; k++) points.push(intermediatePoint(origin, destination, k / steps));
  points.push(freezePoint(destination.lat, destination.lon));
  const prepared = new PreparedPath(points);
  return Object.freeze({
    points,
    isFallback: true as const,
    totalDistanceMeters: prepared.totalDistanceMeters,
  });
}

/** Length of a polyline in meters. */
export function pathLengthMeters(path: PathLike): number {
  return preparePath(path).totalDistanceMeters;
}

/** Converts points to GeoJSON `[lon, lat]` positions (GeoJSON is longitude first). */
export function toLonLatPositions(points: readonly LatLon[]): [number, number][] {
  return points.map((p, i) => {
    assertLatLon(p, `points[${String(i)}]`);
    return [p.lon, p.lat];
  });
}

/** Wraps points in a GeoJSON `LineString` geometry for MapLibre/Mapbox sources. */
export function toGeoJsonLineString(points: readonly LatLon[]): {
  type: 'LineString';
  coordinates: [number, number][];
} {
  return { type: 'LineString', coordinates: toLonLatPositions(points) };
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}
