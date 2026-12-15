/** Machine-readable error categories thrown by this package. */
export type RouteProgressErrorCode =
  | 'INVALID_COORDINATE'
  | 'INVALID_PATH'
  | 'INVALID_ARGUMENT'
  | 'INVALID_POLYLINE';

/**
 * Thrown for programming errors: invalid coordinates, empty paths, malformed
 * polylines and out-of-range options. Live GPS input passed to
 * `RouteProgressTracker.pushFix` and `TripStreamRegistry.publish` is rejected
 * with a result value instead, so a noisy device stream never throws.
 */
export class RouteProgressError extends Error {
  readonly code: RouteProgressErrorCode;

  constructor(code: RouteProgressErrorCode, message: string) {
    super(message);
    this.name = 'RouteProgressError';
    this.code = code;
  }
}

/** @internal */
export function invalidArgument(message: string): RouteProgressError {
  return new RouteProgressError('INVALID_ARGUMENT', message);
}

/** @internal Asserts a finite number, optionally bounded (inclusive). */
export function assertFiniteNumber(
  value: unknown,
  name: string,
  min = Number.NEGATIVE_INFINITY,
  max = Number.POSITIVE_INFINITY,
): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    const range =
      min === Number.NEGATIVE_INFINITY && max === Number.POSITIVE_INFINITY
        ? 'a finite number'
        : `a finite number in [${String(min)}, ${String(max)}]`;
    throw invalidArgument(`${name} must be ${range}, received ${String(value)}`);
  }
}

/** @internal Asserts a safe integer, optionally bounded (inclusive). */
export function assertInteger(
  value: unknown,
  name: string,
  min = Number.MIN_SAFE_INTEGER,
  max = Number.MAX_SAFE_INTEGER,
): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidArgument(
      `${name} must be an integer in [${String(min)}, ${String(max)}], received ${String(value)}`,
    );
  }
}
