import { RouteProgressError, assertFiniteNumber } from './errors.js';

/** A WGS84 position in decimal degrees. Latitude first, like Google/OSRM polylines. */
export interface LatLon {
  readonly lat: number;
  readonly lon: number;
}

/** IUGG mean Earth radius in meters, used for every distance in this package. */
export const EARTH_RADIUS_METERS = 6_371_008.8;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/** Meters per degree of latitude (and of longitude at the equator) on the mean sphere. */
export const METERS_PER_DEGREE = EARTH_RADIUS_METERS * DEG_TO_RAD;

/**
 * True when `value` has finite numeric `lat` in [-90, 90] and `lon` in [-180, 180].
 * Rejects `NaN`, `Infinity`, strings and missing fields.
 */
export function isValidLatLon(value: unknown): value is LatLon {
  if (typeof value !== 'object' || value === null) return false;
  const { lat, lon } = value as { lat?: unknown; lon?: unknown };
  return (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180
  );
}

/** Throws `RouteProgressError('INVALID_COORDINATE')` unless {@link isValidLatLon} holds. */
export function assertLatLon(value: unknown, label = 'point'): asserts value is LatLon {
  if (!isValidLatLon(value)) {
    let shown: string;
    if (typeof value === 'object' && value !== null) {
      const { lat, lon } = value as { lat?: unknown; lon?: unknown };
      shown = `{ lat: ${String(lat)}, lon: ${String(lon)} }`;
    } else {
      shown = String(value);
    }
    throw new RouteProgressError(
      'INVALID_COORDINATE',
      `${label} must have finite lat in [-90, 90] and lon in [-180, 180], received ${shown}`,
    );
  }
}

/** @internal Copies only `lat`/`lon` into a frozen object, dropping any extra fields. */
export function freezePoint(lat: number, lon: number): LatLon {
  return Object.freeze({ lat, lon });
}

/** Normalises any finite angle into [0, 360). */
export function normalizeBearing(deg: number): number {
  assertFiniteNumber(deg, 'deg');
  const r = deg % 360;
  const n = r < 0 ? r + 360 : r;
  // Avoid returning -0 or exactly 360 after floating-point rounding.
  return n === 360 || Object.is(n, -0) ? 0 : n;
}

/** @internal Wraps a longitude difference into [-180, 180). */
export function wrapLongitudeDelta(deltaDeg: number): number {
  const r = (((deltaDeg + 180) % 360) + 360) % 360;
  return r - 180;
}

/** @internal Wraps a longitude into [-180, 180]. Keeps +180 as +180. */
export function wrapLongitude(lon: number): number {
  if (lon >= -180 && lon <= 180) return lon;
  return wrapLongitudeDelta(lon);
}

/** Great-circle (haversine) distance in meters. */
export function distanceMeters(a: LatLon, b: LatLon): number {
  assertLatLon(a, 'a');
  assertLatLon(b, 'b');
  return haversine(a, b);
}

/** @internal Haversine without validation, for hot loops over pre-validated points. */
export function haversine(a: LatLon, b: LatLon): number {
  const phi1 = a.lat * DEG_TO_RAD;
  const phi2 = b.lat * DEG_TO_RAD;
  const dPhi = phi2 - phi1;
  const dLambda = wrapLongitudeDelta(b.lon - a.lon) * DEG_TO_RAD;
  const s =
    Math.sin(dPhi / 2) ** 2 + Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(s)));
}

/**
 * Initial great-circle bearing from `from` to `to`, in degrees clockwise from
 * true north, normalised to [0, 360). Identical points return 0; use
 * {@link bearingIfMoved} when the points may coincide.
 */
export function bearingDeg(from: LatLon, to: LatLon): number {
  assertLatLon(from, 'from');
  assertLatLon(to, 'to');
  return rawBearing(from, to);
}

/** @internal Bearing without validation. */
export function rawBearing(from: LatLon, to: LatLon): number {
  const phi1 = from.lat * DEG_TO_RAD;
  const phi2 = to.lat * DEG_TO_RAD;
  const dLambda = wrapLongitudeDelta(to.lon - from.lon) * DEG_TO_RAD;
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  if (x === 0 && y === 0) return 0;
  return normalizeBearing(Math.atan2(y, x) * RAD_TO_DEG);
}

/**
 * Bearing from `prev` to `next`, or `null` when the vehicle moved less than
 * `minMeters`. Feeding `null` to a {@link HeadingSmoother} holds the last
 * heading, so GPS wobble at a red light cannot spin the marker.
 */
export function bearingIfMoved(prev: LatLon, next: LatLon, minMeters = 3): number | null {
  assertLatLon(prev, 'prev');
  assertLatLon(next, 'next');
  assertFiniteNumber(minMeters, 'minMeters', 0);
  const d = haversine(prev, next);
  if (d === 0 || d < minMeters) return null;
  return rawBearing(prev, next);
}

/**
 * Signed shortest rotation from `fromDeg` to `toDeg`, in [-180, 180).
 * `shortestBearingDelta(350, 10) === 20` and `shortestBearingDelta(10, 350) === -20`.
 * An exact half-turn returns -180.
 */
export function shortestBearingDelta(fromDeg: number, toDeg: number): number {
  assertFiniteNumber(fromDeg, 'fromDeg');
  assertFiniteNumber(toDeg, 'toDeg');
  // Normalise first: `toDeg - fromDeg` overflows to Infinity for extreme finite inputs.
  const d = wrapLongitudeDelta(normalizeBearing(toDeg) - normalizeBearing(fromDeg));
  return Object.is(d, -0) ? 0 : d;
}

/** @internal A 3D unit vector on the unit sphere. */
export type Vec3 = readonly [number, number, number];

/** @internal Unit vector for a validated position. */
export function toVector(p: LatLon): Vec3 {
  const phi = p.lat * DEG_TO_RAD;
  const lambda = p.lon * DEG_TO_RAD;
  const c = Math.cos(phi);
  return [c * Math.cos(lambda), c * Math.sin(lambda), Math.sin(phi)];
}

/** @internal Frozen position for a (not necessarily normalised) non-zero vector. */
export function fromVector(x: number, y: number, z: number): LatLon {
  const lat = Math.atan2(z, Math.sqrt(x * x + y * y)) * RAD_TO_DEG;
  const lon = Math.atan2(y, x) * RAD_TO_DEG;
  return freezePoint(lat, wrapLongitude(lon));
}

/**
 * @internal Unit tangent at `a` pointing along the great circle toward `b`.
 * For coincident or antipodal points the direction is undefined; a
 * deterministic one is chosen (toward the North Pole, or toward lon 0 from a
 * pole), so an antipodal fallback line is still one half great circle.
 */
export function tangentToward(a: Vec3, b: Vec3): Vec3 {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  let tx = b[0] - dot * a[0];
  let ty = b[1] - dot * a[1];
  let tz = b[2] - dot * a[2];
  let n = Math.sqrt(tx * tx + ty * ty + tz * tz);
  if (n < 1e-12) {
    // North Pole projected onto the tangent plane at `a`; from a pole, use lon 0.
    const ref: Vec3 = Math.abs(a[2]) > 1 - 1e-12 ? [1, 0, 0] : [0, 0, 1];
    const d = a[0] * ref[0] + a[1] * ref[1] + a[2] * ref[2];
    tx = ref[0] - d * a[0];
    ty = ref[1] - d * a[1];
    tz = ref[2] - d * a[2];
    n = Math.sqrt(tx * tx + ty * ty + tz * tz);
  }
  return [tx / n, ty / n, tz / n];
}

/**
 * @internal Great-circle intermediate point at fraction `f` in [0, 1].
 * Uses `cos(fδ)·a + sin(fδ)·t` with the unit tangent `t`, which stays stable
 * for antipodal and near-antipodal endpoints (where `sin δ` → 0).
 */
export function intermediatePoint(a: LatLon, b: LatLon, f: number): LatLon {
  const delta = haversine(a, b) / EARTH_RADIUS_METERS;
  if (delta === 0) return freezePoint(a.lat, a.lon);
  const va = toVector(a);
  const t = tangentToward(va, toVector(b));
  const theta = f * delta;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  return fromVector(c * va[0] + s * t[0], c * va[1] + s * t[1], c * va[2] + s * t[2]);
}
