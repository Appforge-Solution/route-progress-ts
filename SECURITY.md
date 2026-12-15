# Security

Report vulnerabilities privately through the repository's Security tab. If private reporting is unavailable, contact [AppForge Solution Kft.](https://appforge.hu) to arrange a private channel. Include the affected version, runtime, a minimal synthetic input and the observed and expected behaviour. Omit API keys, access tokens and real trip or location data. Please allow time for a fix before public disclosure.

Security fixes target the latest release.

## Handling untrusted input

- Treat device locations, routing responses and stream frames as untrusted. `RouteProgressTracker.pushFix` and `TripStreamRegistry.publish` validate every field and return a rejection instead of throwing. Library functions called with invalid arguments throw `RouteProgressError`.
- `decodePolyline` runs in linear time and rejects illegal characters, truncated input, numeric overflow and out-of-range coordinates. Cap the encoded string length at your transport boundary before decoding, since the output size grows with the input.
- `TripStreamRegistry` bounds memory per subscriber (`maxBufferSize`) and the number of remembered ended trips (`maxClosedTrips`). Limit how many trips and subscriptions one client may open, and authenticate every producer. Epochs and sequence numbers stop replays and duplicates, but they are not authentication.
- Location history is personal data. This package keeps only the last fix, the current route and buffered frames in memory, and never writes to storage or the network. Call `reset()`, `endTrip()` or `close()` when a trip ends.

## Limits

Distances assume a spherical Earth. Off-route and ETA outputs are estimates for map display and user feedback. Do not use straight-line fallback geometry for fares, dispatch decisions or safety-related navigation.
