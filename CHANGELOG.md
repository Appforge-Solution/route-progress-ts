# Changelog

## 0.1.0 — Unreleased

- Validated `{ lat, lon }` geometry with haversine distance, initial bearing, `bearingIfMoved` and `shortestBearingDelta`.
- Polyline5/Polyline6 encoder and decoder with strict error reporting.
- `nearestOnPath` with forward-progress (`minDistanceAlongMeters`) and look-ahead (`maxDistanceAlongMeters`) windows for loops, cloverleafs and U-turns.
- Zero-gap `splitPathAtPoint` / `splitPathAtDistance`, `interpolateAlong` and `buildOfflineFallbackPath` with `isFallback` provenance.
- `HeadingSmoother` with unwrapped rotation for continuous marker animation.
- `RerouteController` with consecutive-fix confirmation, cooldown, trigger-anchored grid suppression and fallback pacing.
- `RouteProgressTracker` with GPS teleport/accuracy rejection, re-anchoring and blended dynamic ETA.
- `TripStreamRegistry` with session epochs, de-duplication, bounded ring buffers, `AbortSignal` support and idempotent cleanup.

### Hardening before release

- Session epochs come from a registry-wide monotonic counter, so an evicted and re-opened trip never re-issues an old epoch; overflow past `Number.MAX_SAFE_INTEGER` throws.
- Published envelopes are validated (including a required `data` payload) and frozen before any state changes.
- Subscription-only trips are pruned when their last subscriber leaves (`tripCount` getter added); `endTrip`/`close` detach abort listeners immediately.
- Great-circle projection and interpolation on segments: exact splits at any latitude. `PreparedPath.cumulativeMeters` is now a frozen `readonly number[]`.
- Antipodal endpoints in `buildOfflineFallbackPath` produce a half great circle.
- Tracker: jump re-anchoring needs a coherent run of distinct, plausible fixes and never teleports route progress; the snap window is bounded by `lookaheadMeters` (now a 30 m margin) plus `lookaheadSpeedMs` (new, 50 m/s) times elapsed time; `clearRoute` resets jump state; timestamps outside ±8.64e15 ms are `invalid_fix`.
- `shortestBearingDelta` no longer returns `NaN` for extreme finite inputs.
- Tracker snap window is also bounded by actual displacement (`1.5 × distance from the last progress point + snapMarginMeters`, new option, default 20 m) and by the next U-turn of the route; passing an apex needs speed that covers the drive, or two consecutive fixes moving against the current leg. A shortcut past a loop needs two off-route fixes in a row. Progress time window now counts from when progress last advanced.
- Tracker jump recovery: a fix near a pending rejected jump stays part of the jump run instead of being accepted once `distance / time` drops under `maxSpeedMs`; re-anchoring needs a steadily moving run with at least `reanchorMinTravelMeters` (new option, default 15 m) of net travel; runs expire after 30 s; `updateRoute` discards a pending run; a re-anchoring fix never reports `arrived`.
- Tracker reads every fix field once inside `try` (a throwing getter is `invalid_fix`) and keeps a frozen copy, so mutating and re-sending the same fix object works. `ProgressUpdate.fix` is that copy.
- Trip streams: after a tombstone is evicted or `deleteTrip`, frames for trips without a session need an epoch above the highest forgotten one (`stale_epoch` otherwise), so a late frame cannot resurrect a forgotten trip or reach `replayLatest`. `publish` re-checks `closed` after reading the envelope.
