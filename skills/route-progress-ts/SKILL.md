---
name: route-progress-ts
description: Add live route progress to ride-hailing, delivery, courier or fleet maps in TypeScript - split the route into traveled and remaining lines under the vehicle marker, snap GPS fixes on looping routes, rotate the vehicle icon without spinning, decide when to reroute without OSRM/Valhalla loops, and consume reconnecting trip streams without stale frames.
license: MIT
---

# Track live route progress

Use `@appforge-solution/route-progress-ts` (zero runtime dependencies; React Native/Expo, browsers, Node 22+, Bun, Cloudflare Workers). See the [package guide](https://github.com/Appforge-Solution/route-progress-ts/blob/main/README.md) for complete examples.

1. Identify the route source and its polyline precision. Valhalla, OSRM `geometries=polyline6` and `go-routing-resilience` use `decodePolyline(encoded, 6)`; Google and default OSRM use precision 5. Keep points as `{ lat, lon }`. Convert to GeoJSON only at the map boundary with `toGeoJsonLineString` (longitude first).
2. Create one `RouteProgressTracker` per trip and call `updateRoute(points, durationSec)`. When the router is unreachable, install `buildOfflineFallbackPath(origin, destination)` with duration `null` and show it as an estimate.
3. Pass every device location to `pushFix` with `timestampMs`, and `speedMs` / `accuracyMeters` when the platform provides them. Ignore rejected results and do not retry them. Never feed the same fix twice.
4. Render `traveled` and `remaining` as two line layers and place the marker at `snap.snappedPoint`. Animate rotation with `rotationDeg`, which is unwrapped, so transitions never cross north the long way. Show `etaSeconds` only when it is not `null`.
5. On `reroute.shouldReroute`, issue exactly one routing request. Install the new route with `updateRoute`, or call `rerouteController.acknowledgeRerouteFailure()` if the request fails. Do not add an extra `distance > threshold` check of your own, because that brings back the reroute loop.
6. For WebSocket/SSE feeds, call `TripStreamRegistry.beginSession(tripId)` on every connect and publish with that epoch plus a per-session `sequence`. Consume with `for await` and an `AbortSignal`, and call `endTrip` when the trip finishes.
7. Write deterministic tests by passing synthetic `timestampMs` values. The library starts no timers.

Treat straight-line fallback distances as display-only, never as fare or dispatch inputs. Keep real trip locations out of logs, issues and test fixtures.
