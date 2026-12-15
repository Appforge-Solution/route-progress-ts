import { describe, expect, it } from 'vitest';
import { RouteProgressError, decodePolyline, encodePolyline, type LatLon } from '../src/index.js';
import { seededRandom } from './helpers.js';

// Reference vector from the published Encoded Polyline Algorithm Format description.
const REFERENCE_POINTS: LatLon[] = [
  { lat: 38.5, lon: -120.2 },
  { lat: 40.7, lon: -120.95 },
  { lat: 43.252, lon: -126.453 },
];
const REFERENCE_ENCODED = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';

describe('polyline5', () => {
  it('encodes the reference vector', () => {
    expect(encodePolyline(REFERENCE_POINTS)).toBe(REFERENCE_ENCODED);
  });

  it('decodes the reference vector', () => {
    expect(decodePolyline(REFERENCE_ENCODED)).toEqual(REFERENCE_POINTS);
  });

  it('encodes a single negative value like the reference (-179.9832104)', () => {
    expect(encodePolyline([{ lat: 0, lon: -179.9832104 }])).toBe('?`~oia@');
  });

  it('handles empty input', () => {
    expect(encodePolyline([])).toBe('');
    expect(decodePolyline('')).toEqual([]);
  });
});

describe('round-trips', () => {
  it.each([5, 6])('random paths survive precision %d', (precision) => {
    const random = seededRandom(precision * 7919);
    const step = 10 ** -precision;
    for (let run = 0; run < 25; run++) {
      const points: LatLon[] = [];
      for (let i = 0; i < 40; i++) {
        points.push({ lat: random() * 180 - 90, lon: random() * 360 - 180 });
      }
      const decoded = decodePolyline(encodePolyline(points, precision), precision);
      expect(decoded).toHaveLength(points.length);
      decoded.forEach((p, i) => {
        const original = points[i];
        if (original === undefined) throw new Error('unreachable');
        expect(Math.abs(p.lat - original.lat)).toBeLessThanOrEqual(step / 2 + 1e-12);
        expect(Math.abs(p.lon - original.lon)).toBeLessThanOrEqual(step / 2 + 1e-12);
      });
      // Re-encoding decoded output is byte-identical.
      expect(encodePolyline(decoded, precision)).toBe(encodePolyline(points, precision));
    }
  });

  it('keeps six decimals with polyline6 (OSRM/Valhalla interop)', () => {
    const points: LatLon[] = [
      { lat: 47.497913, lon: 19.040236 },
      { lat: 47.498001, lon: 19.040987 },
      { lat: -33.868820, lon: 151.209296 },
    ];
    expect(decodePolyline(encodePolyline(points, 6), 6)).toEqual(points);
    const lossy = decodePolyline(encodePolyline(points, 5), 5);
    expect(lossy[0]?.lat).toBe(47.49791);
  });

  it('handles the coordinate extremes', () => {
    const points: LatLon[] = [
      { lat: 90, lon: 180 },
      { lat: -90, lon: -180 },
      { lat: 0, lon: 0 },
    ];
    expect(decodePolyline(encodePolyline(points, 6), 6)).toEqual(points);
  });
});

describe('malformed input', () => {
  const expectCode = (fn: () => unknown, code: string): void => {
    try {
      fn();
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(RouteProgressError);
      expect((error as RouteProgressError).code).toBe(code);
    }
  };

  it('rejects illegal characters', () => {
    expectCode(() => decodePolyline('_p~iF ~ps|U'), 'INVALID_POLYLINE');
  });

  it('rejects truncated input (latitude without longitude)', () => {
    expectCode(() => decodePolyline('_p~iF'), 'INVALID_POLYLINE');
    expectCode(() => decodePolyline('_p~iF~ps|'), 'INVALID_POLYLINE');
  });

  it('rejects coordinates out of range (polyline6 decoded as polyline5)', () => {
    const encoded6 = encodePolyline([{ lat: 47.5, lon: 120 }], 6);
    expectCode(() => decodePolyline(encoded6, 5), 'INVALID_POLYLINE');
  });

  it('rejects overflow', () => {
    expectCode(() => decodePolyline('~'.repeat(20)), 'INVALID_POLYLINE');
  });

  it('rejects invalid precision and coordinates', () => {
    expectCode(() => encodePolyline(REFERENCE_POINTS, 11), 'INVALID_ARGUMENT');
    expectCode(() => decodePolyline(REFERENCE_ENCODED, 1.5), 'INVALID_ARGUMENT');
    expectCode(() => encodePolyline([{ lat: Number.NaN, lon: 0 }]), 'INVALID_COORDINATE');
  });
});
