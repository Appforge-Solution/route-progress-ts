import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

type Api = typeof import('../src/index.js');

// Imports the built bundle (`pretest` runs the build) to prove the published ESM works.
const distUrl = new URL('../dist/index.js', import.meta.url).href;

describe('built package', () => {
  it('exposes the public API from dist', async () => {
    const api = (await import(distUrl)) as Api;
    for (const name of [
      'nearestOnPath',
      'splitPathAtPoint',
      'interpolateAlong',
      'decodePolyline',
      'encodePolyline',
      'buildOfflineFallbackPath',
      'bearingDeg',
      'bearingIfMoved',
      'shortestBearingDelta',
      'HeadingSmoother',
      'RerouteController',
      'RouteProgressTracker',
      'TripStreamRegistry',
    ] as const) {
      expect(api[name]).toBeTypeOf('function');
    }
    expect(api.shortestBearingDelta(350, 10)).toBe(20);
  });

  it('has no runtime dependencies and no Node-only imports', async () => {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies ?? {}).toEqual({});
    const bundle = await readFile(new URL('../dist/index.js', import.meta.url), 'utf8');
    expect(bundle).not.toMatch(/from\s+['"](node:|fs|path|events|react)/);
    expect(bundle).not.toMatch(/require\(/);
  });
});
