import { RouteProgressError, assertInteger } from './errors.js';
import { type LatLon, assertLatLon, freezePoint } from './geo.js';

/**
 * Encoded Polyline Algorithm Format (latitude first). Precision 5 is the
 * Google / OSRM default; precision 6 ("polyline6") is used by Valhalla, OSRM
 * `geometries=polyline6` and `go-routing-resilience`.
 *
 * The implementation uses plain arithmetic rather than 32-bit bitwise operators,
 * so precisions up to 10 never overflow.
 */

const MAX_PRECISION = 10;

function factorFor(precision: number): number {
  assertInteger(precision, 'precision', 0, MAX_PRECISION);
  return 10 ** precision;
}

/** Rounds half away from zero, matching the reference encoder on negative values. */
function roundHalfAwayFromZero(value: number): number {
  return value < 0 ? -Math.round(-value) : Math.round(value);
}

function encodeSigned(value: number, out: string[]): void {
  // Zig-zag: non-negative values map to even numbers, negative values to odd numbers.
  let n = value < 0 ? -2 * value - 1 : 2 * value;
  while (n >= 32) {
    out.push(String.fromCharCode((n % 32) + 32 + 63));
    n = Math.floor(n / 32);
  }
  out.push(String.fromCharCode(n + 63));
}

/** Encodes `points` (lat/lon degrees) into an encoded polyline string. */
export function encodePolyline(points: readonly LatLon[], precision = 5): string {
  const factor = factorFor(precision);
  if (!Array.isArray(points)) {
    throw new RouteProgressError('INVALID_PATH', 'points must be an array');
  }
  const out: string[] = [];
  let prevLat = 0;
  let prevLon = 0;
  for (let i = 0; i < points.length; i++) {
    const p: unknown = points[i];
    assertLatLon(p, `points[${String(i)}]`);
    const lat = roundHalfAwayFromZero(p.lat * factor);
    const lon = roundHalfAwayFromZero(p.lon * factor);
    encodeSigned(lat - prevLat, out);
    encodeSigned(lon - prevLon, out);
    prevLat = lat;
    prevLon = lon;
  }
  return out.join('');
}

/**
 * Decodes an encoded polyline into frozen `{ lat, lon }` points. Throws
 * `RouteProgressError('INVALID_POLYLINE')` on illegal characters, truncated
 * input, numeric overflow or decoded coordinates outside WGS84 bounds.
 */
export function decodePolyline(encoded: string, precision = 5): LatLon[] {
  const factor = factorFor(precision);
  if (typeof encoded !== 'string') {
    throw new RouteProgressError('INVALID_POLYLINE', 'encoded polyline must be a string');
  }
  const points: LatLon[] = [];
  const length = encoded.length;
  let index = 0;
  let lat = 0;
  let lon = 0;

  const readSigned = (): number => {
    let result = 0;
    let multiplier = 1;
    let chunk: number;
    do {
      if (index >= length) {
        throw new RouteProgressError(
          'INVALID_POLYLINE',
          `truncated polyline at character ${String(index)}`,
        );
      }
      chunk = encoded.charCodeAt(index) - 63;
      if (chunk < 0 || chunk > 63) {
        throw new RouteProgressError(
          'INVALID_POLYLINE',
          `illegal polyline character at index ${String(index)}`,
        );
      }
      index++;
      result += (chunk % 32) * multiplier;
      multiplier *= 32;
      if (multiplier > 2 ** 50) {
        throw new RouteProgressError('INVALID_POLYLINE', 'polyline value overflow');
      }
    } while (chunk >= 32);
    return result % 2 === 1 ? -(result + 1) / 2 : result / 2;
  };

  while (index < length) {
    lat += readSigned();
    lon += readSigned();
    const point = freezePoint(lat / factor, lon / factor);
    if (Math.abs(point.lat) > 90 || Math.abs(point.lon) > 180) {
      throw new RouteProgressError(
        'INVALID_POLYLINE',
        `decoded coordinate out of range at point ${String(points.length)}; check the precision (5 vs 6)`,
      );
    }
    points.push(point);
  }
  return points;
}
