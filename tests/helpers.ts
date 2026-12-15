import { METERS_PER_DEGREE, type LatLon } from '../src/index.js';

/** Moves `base` by `northMeters` / `eastMeters` on a local flat-earth approximation. */
export function offset(base: LatLon, northMeters: number, eastMeters: number): LatLon {
  return {
    lat: base.lat + northMeters / METERS_PER_DEGREE,
    lon: base.lon + eastMeters / (METERS_PER_DEGREE * Math.cos((base.lat * Math.PI) / 180)),
  };
}

/** Deterministic PRNG (mulberry32) so simulations are reproducible. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A synthetic city origin (open ocean-free mid-latitude; no real address). */
export const ORIGIN: LatLon = { lat: 47.5, lon: 19.05 };
