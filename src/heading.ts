import { assertFiniteNumber, invalidArgument } from './errors.js';
import { normalizeBearing, shortestBearingDelta } from './geo.js';

export interface HeadingSmootherOptions {
  /**
   * Fraction of the remaining turn applied per update, in (0, 1]. 1 disables
   * smoothing. Default 0.35.
   */
  readonly alpha?: number;
  /**
   * When set, `update(target, elapsedMs)` uses a time-based factor
   * `1 - exp(-elapsedMs / timeConstantMs)` instead of `alpha`, so irregular
   * fix intervals smooth consistently.
   */
  readonly timeConstantMs?: number;
  /** Turns smaller than this many degrees are ignored. Default 0. */
  readonly deadbandDeg?: number;
}

/** Current smoothed heading. */
export interface HeadingState {
  /** Heading normalised to [0, 360). Use it for display and maths. */
  readonly headingDeg: number;
  /**
   * Unwrapped cumulative rotation (can exceed 360 or go negative). Feed this
   * to CSS `rotate()`, Mapbox/MapLibre `icon-rotate` or React Native
   * `Animated` so animations always take the short way round through north.
   */
  readonly rotationDeg: number;
}

/**
 * Exponential circular smoother for vehicle headings. It always turns through
 * the shortest arc (350° to 10° is +20°, never -340°) and tracks an unwrapped
 * rotation angle for glitch-free UI animation. `update(null)` holds the
 * current heading, which pairs with `bearingIfMoved` to ignore stationary GPS
 * wobble.
 */
export class HeadingSmoother {
  readonly #alpha: number;
  readonly #timeConstantMs: number | undefined;
  readonly #deadbandDeg: number;
  #rotation: number | null = null;

  constructor(options: HeadingSmootherOptions = {}) {
    const alpha = options.alpha ?? 0.35;
    assertFiniteNumber(alpha, 'alpha', 0, 1);
    if (alpha === 0) throw invalidArgument('alpha must be greater than 0');
    if (options.timeConstantMs !== undefined) {
      assertFiniteNumber(options.timeConstantMs, 'timeConstantMs', 0);
      if (options.timeConstantMs === 0) throw invalidArgument('timeConstantMs must be greater than 0');
    }
    const deadband = options.deadbandDeg ?? 0;
    assertFiniteNumber(deadband, 'deadbandDeg', 0, 180);
    this.#alpha = alpha;
    this.#timeConstantMs = options.timeConstantMs;
    this.#deadbandDeg = deadband;
  }

  /**
   * Moves toward `targetDeg`. The first non-null target is adopted directly.
   * Returns the current state, or `null` while no heading is known.
   */
  update(targetDeg: number | null, elapsedMs?: number): HeadingState | null {
    if (elapsedMs !== undefined) assertFiniteNumber(elapsedMs, 'elapsedMs', 0);
    if (targetDeg === null) return this.state;
    assertFiniteNumber(targetDeg, 'targetDeg');
    const target = normalizeBearing(targetDeg);
    if (this.#rotation === null) {
      this.#rotation = target;
      return this.state;
    }
    const delta = shortestBearingDelta(normalizeBearing(this.#rotation), target);
    if (Math.abs(delta) <= this.#deadbandDeg) return this.state;
    const factor =
      this.#timeConstantMs !== undefined && elapsedMs !== undefined
        ? 1 - Math.exp(-elapsedMs / this.#timeConstantMs)
        : this.#alpha;
    this.#rotation += factor * delta;
    return this.state;
  }

  /** Snaps to `headingDeg` immediately, still through the shortest arc. */
  jumpTo(headingDeg: number): HeadingState {
    assertFiniteNumber(headingDeg, 'headingDeg');
    const target = normalizeBearing(headingDeg);
    this.#rotation =
      this.#rotation === null
        ? target
        : this.#rotation + shortestBearingDelta(normalizeBearing(this.#rotation), target);
    return { headingDeg: normalizeBearing(this.#rotation), rotationDeg: this.#rotation };
  }

  /** Forgets the heading; the next target is adopted directly. */
  reset(): void {
    this.#rotation = null;
  }

  get state(): HeadingState | null {
    if (this.#rotation === null) return null;
    return { headingDeg: normalizeBearing(this.#rotation), rotationDeg: this.#rotation };
  }

  get headingDeg(): number | null {
    return this.#rotation === null ? null : normalizeBearing(this.#rotation);
  }

  get rotationDeg(): number | null {
    return this.#rotation;
  }
}
