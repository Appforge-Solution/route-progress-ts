export { RouteProgressError, type RouteProgressErrorCode } from './errors.js';
export {
  type LatLon,
  EARTH_RADIUS_METERS,
  METERS_PER_DEGREE,
  isValidLatLon,
  assertLatLon,
  normalizeBearing,
  distanceMeters,
  bearingDeg,
  bearingIfMoved,
  shortestBearingDelta,
} from './geo.js';
export { encodePolyline, decodePolyline } from './polyline.js';
export {
  PreparedPath,
  type PathLike,
  type NearestOnPathOptions,
  type PathSnap,
  type PathSplit,
  type AlongPoint,
  type FallbackRoute,
  preparePath,
  nearestOnPath,
  splitPathAtPoint,
  splitPathAtDistance,
  interpolateAlong,
  buildOfflineFallbackPath,
  pathLengthMeters,
  toLonLatPositions,
  toGeoJsonLineString,
} from './path.js';
export { HeadingSmoother, type HeadingSmootherOptions, type HeadingState } from './heading.js';
export {
  RerouteController,
  quantizeOffset,
  type RerouteReason,
  type RerouteDecision,
  type RerouteControllerOptions,
  type RerouteInput,
  type RerouteControllerState,
  type GridCell,
} from './reroute.js';
export {
  RouteProgressTracker,
  type GpsFix,
  type FixRejectionReason,
  type RejectedFix,
  type ProgressUpdate,
  type FixResult,
  type RouteProgressTrackerOptions,
  type UpdateRouteOptions,
  type RouteInput,
} from './tracker.js';
export {
  TripStreamRegistry,
  type AbortSignalLike,
  type TripUpdate,
  type PublishResult,
  type PublishRejection,
  type SubscribeOptions,
  type TripStreamRegistryOptions,
  type TripSubscription,
  type TripStreamState,
} from './stream.js';
