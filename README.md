# route-progress-ts

[![CI](https://github.com/Appforge-Solution/route-progress-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/Appforge-Solution/route-progress-ts/actions/workflows/ci.yml)
[![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178c6)](tsconfig.json)
[![Zero runtime dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)](package.json)
[![License MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Live route progress for ride-hailing, food delivery, courier and fleet maps. One small, dependency-free TypeScript package handles five problems that map SDKs leave to you:

| Problem on the live map | What this package does |
| --- | --- |
| A static route line stays painted behind the car | `splitPathAtPoint` returns **traveled** and **remaining** lines that meet exactly under the marker |
| 10–20 m GPS wobble starts endless OSRM/Valhalla reroute loops | `RerouteController` needs consecutive fixes, a cooldown and a new place before it asks again |
| The car icon spins 340° the wrong way at north, or twitches at a red light | `bearingIfMoved` ignores standstill wobble; `shortestBearingDelta` and `HeadingSmoother` always turn the short way |
| A straight-line fallback route (router offline) triggers reroutes every few seconds | Fallback geometry is tagged `isFallback: true` and gets a wider threshold and paced retries |
| A WebSocket reconnect replays old positions from a previous session | `TripStreamRegistry` drops stale epochs, de-duplicates and bounds every consumer's buffer |

- Zero runtime dependencies. ESM with `.d.ts` types. Compiled against the plain `ES2022` library, with no DOM, Node or React types.
- Runs unchanged in React Native / Expo, browsers, Next.js, Node 22+, Bun and Cloudflare Workers.
- Works with MapLibre, Mapbox, Google Maps, Leaflet or `react-native-maps`, because it only deals in `{ lat, lon }` arrays.
- Deterministic: every time value comes from your fixes (`timestampMs`, `nowMs`). The engine starts no timers, so tests never flake.

## Install

```sh
npm install @appforge-solution/route-progress-ts
```

## Quickstart: one tracker per trip

```ts
import {
  RouteProgressTracker,
  decodePolyline,
  toGeoJsonLineString,
} from '@appforge-solution/route-progress-ts';

const tracker = new RouteProgressTracker();

// OSRM `geometries=polyline6` or Valhalla `shape`: precision 6.
tracker.updateRoute(decodePolyline(route.geometry, 6), route.durationSec);

function onLocation(fix: { lat: number; lon: number; timestampMs: number; speedMs?: number; accuracyMeters?: number }) {
  const result = tracker.pushFix(fix);
  if (!result.accepted) return; // 'low_accuracy' | 'implausible_jump' | 'stale_timestamp' | ...

  traveledSource.setData(toGeoJsonLineString(result.traveled)); // grey line behind the car
  remainingSource.setData(toGeoJsonLineString(result.remaining)); // blue line ahead
  marker.setLngLat([result.snap.snappedPoint.lon, result.snap.snappedPoint.lat]);
  if (result.rotationDeg !== null) marker.setRotation(result.rotationDeg); // unwrapped: never spins backwards
  etaLabel.textContent = result.etaSeconds === null ? '—' : `${Math.ceil(result.etaSeconds / 60)} min`;

  if (result.reroute.shouldReroute) void requestNewRoute(fix); // at most once per real deviation
}
```

`pushFix` never throws for bad device data. Each fix is either accepted or rejected with a reason. An accepted fix returns:

| Field | Meaning |
| --- | --- |
| `traveled`, `remaining` | `LatLon[]` lines. `traveled.at(-1)` and `remaining[0]` are the same object as `snap.snappedPoint`. Each has at least 2 points, so both are valid GeoJSON LineStrings. |
| `snap` | `snappedPoint`, `segmentIndex`, `segmentT`, `distanceFromPathMeters`, `distanceAlongMeters`, `remainingDistanceMeters`, `progressRatio` |
| `headingDeg`, `rotationDeg` | Smoothed heading in `[0, 360)` and the unwrapped rotation to animate with (`null` until the vehicle first moves) |
| `speedMs`, `etaSeconds`, `etaAtMs` | Smoothed speed and the remaining time, which blends the router duration (scaled by remaining distance) with measured speed |
| `reroute` | `{ shouldReroute, reason, distanceFromPathMeters, thresholdMeters, consecutiveOffRouteFixes }` |
| `arrived`, `isFallback`, `routeRevision`, `reanchored` | Status flags. Use `routeRevision` to drop results computed against a replaced route. |

Fixes are rejected when coordinates are invalid, a field getter throws, the timestamp is outside ±8.64e15 ms (`invalid_fix`), `accuracyMeters > maxAccuracyMeters` (default 50), the timestamp is not newer than the last accepted one, or the implied speed is above `maxSpeedMs` (default 70 m/s, plus a 25 m jitter allowance). Without a route every fix gets `no_route` and is ignored for jump recovery. `pushFix` reads each field of the fix once and keeps its own frozen copy (returned as `result.fix` on accepted fixes), so you can mutate and re-send the same object.

**Jump recovery.** Rejected jumps are collected into a candidate run. A jump only extends the run when it has a later timestamp than the previous candidate, different coordinates (a frozen, replayed position never counts) and is itself a plausible move from it under the same speed rule; a jump that is not restarts the run. While a run is pending, a fix within `max(teleportJitterMeters, reanchorMinTravelMeters)` (25 m by default) of the latest jump (and closer to it than to the GPS baseline) is judged as part of the run, even when enough time has passed for the jump to look like a plausible drive from the baseline. So `0, 200, 200, 200` never sneaks through at 200 m / 3 s, and a teleported cluster cannot be waited out. The fix is accepted with `reanchored: true` and becomes the new GPS baseline only when the last `reanchorAfterRejectedFixes` candidates (default 3) move steadily: each one farther from the first than the one before, and at least `reanchorMinTravelMeters` (default 15) between first and last. A cluster that jitters in place (`248, 249, 250, 249, 250`) never re-anchors. A run that gets no rejected fix for 30 s is forgotten. A normal accepted fix, `updateRoute()`, `clearRoute()` and `reset()` discard the run.

Re-anchoring moves the GPS baseline, not the progress floor. On the re-anchoring fix, progress stays inside the snap windows described below and `arrived` is always `false`. After that the new baseline is trusted: if a moving, coherent track of bad fixes persists, progress follows it like a real vehicle, limited by the snap windows below.

**Loop-safe snapping.** Progress (the along-route distance of on-route fixes) never moves backwards. Each fix can move it forward by no more than the smallest of three bounds:

- time: `lookaheadMeters + lookaheadSpeedMs × seconds since progress last advanced` (defaults 30 m and 50 m/s);
- displacement: `1.5 × straight-line distance from the route point where progress last advanced + snapMarginMeters` (default 20 m), so a fix that barely moved cannot jump onto a later pass, however long the vehicle stood still;
- the next U-turn: the first route segment pointing more than 120° away from the leg ahead of progress.

So on a 45 m out-and-back route `0, 10, 9` stays at 10 m, and on a 100 m one `… 61, 60` stays at 61 m. A vehicle that drives round the apex advances normally: when a fix lands within 1 m of the apex the next leg is the return leg, and otherwise progress may pass the apex by up to `snapMarginMeters` when the smoothed speed × seconds since the last fix covers that drive. If the apex had no fix at all (for example GPS dropped out), progress moves onto a later leg that runs the way the vehicle moves only after two fixes in a row each at least `snapMarginMeters` (or `accuracyMeters`, if larger) away from the progress point against the current leg, and only inside the time window.

When a fix is off route, the result reports the nearest point inside the window but progress does not move. After two off-route fixes in a row the tracker also checks further ahead and joins a later part of the route (for example after skipping a loop) only if that point is a plausible straight-line drive from where progress last advanced.

Limits: a single fix never moves progress past an apex unless the measured speed covers the drive. Two consecutive fixes that both move at least `snapMarginMeters` backwards along a U-turn are treated as a real U-turn. A vehicle stopped just before an apex with noisy fixes and no device `speedMs` can show progress up to `snapMarginMeters` past it; passing `speedMs: 0` from the device prevents that.

```ts
import { buildOfflineFallbackPath } from '@appforge-solution/route-progress-ts';

const fallback = buildOfflineFallbackPath(origin, destination); // great-circle line, isFallback: true
tracker.updateRoute(fallback, null); // duration unknown: ETA comes from measured speed
```

Keep provenance end to end. A straight line can be fine for keeping the map alive, but it should never price a trip or assign a vehicle.

### Trip streams with session epochs

```ts
import { TripStreamRegistry } from '@appforge-solution/route-progress-ts';

const streams = new TripStreamRegistry({ defaultMaxBufferSize: 64 });

// Producer (WebSocket handler, Durable Object, SSE bridge...)
function connect(): void {
  const socket = new WebSocket(url);
  // Each connection captures its own epoch. A late message from an old socket
  // still carries the old epoch and is rejected as `stale_epoch`.
  const epoch = streams.beginSession(tripId); // every (re)connect starts a new epoch
  socket.onmessage = (msg) => {
    const { seq, fix } = JSON.parse(msg.data);
    streams.publish({ tripId, sessionEpoch: epoch, sequence: seq, timestampMs: fix.timestampMs, data: fix });
  };
  socket.onclose = () => setTimeout(connect, 1000);
}
connect();

// Consumer (map screen)
const controller = new AbortController();
for await (const update of streams.subscribe(tripId, { signal: controller.signal, replayLatest: true })) {
  render(tracker.pushFix(update.data));
}
// controller.abort(), `break`, streams.endTrip(tripId) or streams.close() all end the loop cleanly.
```

- **Epochs:** a frame from an older epoch is rejected with `stale_epoch`. Frames from an older epoch that are still waiting in a subscriber's buffer are skipped. A newer epoch from the server advances the trip on its own. `beginSession` draws from one registry-wide counter that only increases, so a re-opened trip never gets an epoch it had before, even after its tombstone was evicted. It throws once the counter would pass `Number.MAX_SAFE_INTEGER`.
- **Fencing after a trip is forgotten:** ended trips keep a tombstone (up to `maxClosedTrips`, default 1024) that rejects late frames with `trip_closed`. When a tombstone is evicted, or after `deleteTrip`, the registry no longer knows that trip, so it remembers the highest epoch it dropped. A frame for any trip without a session (unknown, or only subscribed to) is rejected with `stale_epoch` unless its epoch is above that value, so a late frame of a forgotten trip can neither re-create it nor reach `replayLatest`. Epochs from `beginSession` always pass. If your server assigns its own epochs, make them unique across trips (for example a registry-wide counter or a timestamp), or call `beginSession` first; small per-trip epochs for new trips are rejected once any trip with a higher epoch has been forgotten.
- **Validation:** a frame needs a non-empty `tripId`, a non-negative integer `sessionEpoch`, a finite `timestampMs`, an integer `sequence` if present and a `data` payload other than `undefined`. Invalid frames are rejected with `invalid` and change no state. Each envelope field is read once; if reading it (a getter or proxy) throws, the frame is `invalid`, and if it closes the registry, the frame is rejected with `registry_closed` and no trip is created. Accepted frames are copied into a frozen envelope, so changing the object you published afterwards has no effect. `data` is shared by reference, so do not mutate it after publishing.
- **De-duplication:** within a session `sequence` must increase. Without sequences, `timestampMs` must increase.
- **Backpressure:** each subscriber owns a ring buffer. When a stalled UI fills it, the oldest frames are dropped and counted in `droppedCount`.
- **Cleanup:** `return()` is idempotent and resolves pending `next()` calls. `endTrip` and `close` remove abort listeners at once, then let consumers drain what they have buffered before finishing them. Late frames get `trip_closed` until `beginSession` re-opens the trip. A trip that only ever had subscribers is forgotten when its last subscriber leaves; `tripCount` reports how many trips are held.

## Units and conventions

- Coordinates are WGS84 decimal degrees, `{ lat, lon }`, latitude first like encoded polylines. GeoJSON is longitude first: use `toGeoJsonLineString` / `toLonLatPositions`.
- Distances are meters, speeds m/s, durations seconds, times milliseconds. Bearings are degrees clockwise from true north.
- Distances use a spherical Earth (mean radius 6,371,008.8 m). The error against WGS84 is up to about 0.5 %, which is fine for progress and ETA but not for surveying.

## Companion packages

Other open-source mobility packages from AppForge:

- [go-geo-dispatch](https://github.com/Appforge-Solution/go-geo-dispatch): Go dispatch engine with expanding-radius offer waves, per-unit leases and holding zones.
- [go-routing-resilience](https://github.com/Appforge-Solution/go-routing-resilience): Go Valhalla/OSRM client with explicit fallback provenance, shadow comparisons and ETA calibration.
- [go-fare-engine](https://github.com/Appforge-Solution/go-fare-engine): Go fare engine for taximeters, airport transfers, meter review and VAT-inclusive settlement.

Need this built into a production system? See AppForge's [logistics and mobility software development](https://appforge.hu/en/software-development-logistics/).

## Development and agent integration

```sh
npm ci
npm run typecheck   # src against ES2022 only, then tests with Node types
npm test            # builds dist, then runs the Vitest suite
npm pack --dry-run
```

Read [llms.txt](llms.txt) or install the [agent skill](skills/route-progress-ts/SKILL.md):

```sh
npx skills add Appforge-Solution/route-progress-ts
```

See [SECURITY.md](SECURITY.md) for vulnerability reporting and [CHANGELOG.md](CHANGELOG.md) for releases.

[MIT License](LICENSE)

Maintained by [AppForge Solution Kft.](https://appforge.hu) — custom enterprise ERP, mobility platforms, and production AI engineering in Budapest & the EU.
