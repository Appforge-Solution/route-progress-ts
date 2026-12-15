import { assertInteger, invalidArgument } from './errors.js';
import type { GpsFix } from './tracker.js';

/**
 * The subset of `AbortSignal` this module uses. Browser, Node, Bun, Workers
 * and React Native signals all satisfy it.
 */
export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/** One frame of a live trip stream. */
export interface TripUpdate<TData = GpsFix> {
  readonly tripId: string;
  /**
   * Connection/session generation. Frames from an older epoch than the trip's
   * current one are dropped, so a reconnect never replays stale positions.
   */
  readonly sessionEpoch: number;
  /** Per-session sequence number. When absent, `timestampMs` is used for de-duplication. */
  readonly sequence?: number;
  readonly timestampMs: number;
  readonly data: TData;
}

export type PublishRejection =
  | 'invalid'
  | 'stale_epoch'
  /** Same or older sequence (or timestamp) than the last accepted frame of this session. */
  | 'duplicate'
  | 'trip_closed'
  | 'registry_closed';

export type PublishResult =
  | { readonly accepted: true; readonly deliveredTo: number }
  | { readonly accepted: false; readonly reason: PublishRejection };

export interface SubscribeOptions {
  /** Aborting ends the iteration gracefully (`done: true`) and releases the subscription. */
  readonly signal?: AbortSignalLike;
  /** Ring-buffer capacity; the oldest frames are dropped when a consumer stalls. */
  readonly maxBufferSize?: number;
  /** Immediately yield the latest accepted frame of the current session, if any. */
  readonly replayLatest?: boolean;
}

export interface TripStreamRegistryOptions {
  /** Default ring-buffer capacity per subscriber. Default 64. */
  readonly defaultMaxBufferSize?: number;
  /** How many ended trips are remembered to reject late frames. Default 1024. */
  readonly maxClosedTrips?: number;
}

/** A live subscription. Iterate it with `for await`; `return()` is idempotent. */
export interface TripSubscription<TData = GpsFix> extends AsyncIterableIterator<TripUpdate<TData>> {
  readonly tripId: string;
  /** Frames dropped because the ring buffer was full. */
  readonly droppedCount: number;
  /** Frames waiting to be consumed. */
  readonly bufferedCount: number;
  /** True once the subscription has finished and released its resources. */
  readonly closed: boolean;
  next(): Promise<IteratorResult<TripUpdate<TData>, undefined>>;
  return(): Promise<IteratorResult<TripUpdate<TData>, undefined>>;
  [Symbol.asyncIterator](): TripSubscription<TData>;
}

export interface TripStreamState {
  readonly sessionEpoch: number;
  readonly subscriberCount: number;
  readonly closed: boolean;
  readonly lastSequence: number | null;
  readonly lastTimestampMs: number | null;
}

interface TripState<TData> {
  epoch: number;
  lastSequence: number | null;
  lastTimestampMs: number | null;
  latest: TripUpdate<TData> | null;
  closed: boolean;
  readonly subscribers: Set<Subscription<TData>>;
}

const MAX_TRIP_ID_LENGTH = 256;

/** Fixed-capacity FIFO that overwrites the oldest entry when full. */
class RingBuffer<T> {
  readonly #items: (T | undefined)[];
  #head = 0;
  #size = 0;

  constructor(readonly capacity: number) {
    this.#items = new Array<T | undefined>(capacity);
  }

  get size(): number {
    return this.#size;
  }

  /** Returns true when an old entry was overwritten. */
  push(item: T): boolean {
    const tail = (this.#head + this.#size) % this.capacity;
    this.#items[tail] = item;
    if (this.#size < this.capacity) {
      this.#size++;
      return false;
    }
    this.#head = (this.#head + 1) % this.capacity;
    return true;
  }

  shift(): T | undefined {
    if (this.#size === 0) return undefined;
    const item = this.#items[this.#head];
    this.#items[this.#head] = undefined;
    this.#head = (this.#head + 1) % this.capacity;
    this.#size--;
    return item;
  }

  clear(): void {
    this.#items.fill(undefined);
    this.#head = 0;
    this.#size = 0;
  }
}

type Done = IteratorReturnResult<undefined>;
type Result<TData> = IteratorResult<TripUpdate<TData>, undefined>;
const DONE: Done = Object.freeze({ done: true, value: undefined });

class Subscription<TData> implements TripSubscription<TData> {
  readonly tripId: string;
  readonly #buffer: RingBuffer<TripUpdate<TData>>;
  readonly #waiters: ((result: Result<TData>) => void)[] = [];
  readonly #state: TripState<TData>;
  readonly #release: (sub: Subscription<TData>) => void;
  #signal: AbortSignalLike | undefined;
  readonly #onAbort = (): void => {
    this.#finish();
  };
  #dropped = 0;
  #ended = false;
  #closed = false;

  constructor(
    tripId: string,
    state: TripState<TData>,
    capacity: number,
    signal: AbortSignalLike | undefined,
    release: (sub: Subscription<TData>) => void,
  ) {
    this.tripId = tripId;
    this.#state = state;
    this.#buffer = new RingBuffer(capacity);
    this.#release = release;
    this.#signal = signal;
    signal?.addEventListener('abort', this.#onAbort, { once: true });
  }

  get droppedCount(): number {
    return this.#dropped;
  }

  get bufferedCount(): number {
    return this.#buffer.size;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** @internal Delivers a frame from the registry. */
  push(update: TripUpdate<TData>): void {
    if (this.#ended) return;
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      waiter({ done: false, value: update });
      return;
    }
    if (this.#buffer.push(update)) this.#dropped++;
  }

  /**
   * @internal No more input: drain the buffer, then finish. The abort listener
   * is detached right away; only already-buffered frames remain.
   */
  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#detachSignal();
    if (this.#buffer.size === 0) this.#finish();
  }

  next(): Promise<Result<TData>> {
    if (this.#closed) return Promise.resolve(DONE);
    for (;;) {
      const item = this.#buffer.shift();
      if (item === undefined) break;
      // A newer session started while this frame waited in the buffer.
      if (item.sessionEpoch < this.#state.epoch) continue;
      if (this.#ended && this.#buffer.size === 0) {
        // Last buffered frame of an ended stream; release listeners now, deliver it.
        this.#finish();
      }
      return Promise.resolve({ done: false, value: item });
    }
    if (this.#ended) {
      this.#finish();
      return Promise.resolve(DONE);
    }
    return new Promise((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  return(): Promise<Result<TData>> {
    this.#finish();
    return Promise.resolve(DONE);
  }

  [Symbol.asyncIterator](): TripSubscription<TData> {
    return this;
  }

  #detachSignal(): void {
    const signal = this.#signal;
    if (signal === undefined) return;
    this.#signal = undefined;
    signal.removeEventListener('abort', this.#onAbort);
  }

  #finish(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#ended = true;
    this.#buffer.clear();
    this.#detachSignal();
    this.#release(this);
    for (const waiter of this.#waiters.splice(0)) waiter(DONE);
  }
}

/**
 * Per-trip fan-out of live location frames to `AsyncIterable` consumers.
 *
 * - Session epochs: frames from an older epoch are dropped, including frames
 *   already sitting in a subscriber's buffer when a newer session starts.
 *   `beginSession` draws from one registry-wide, strictly increasing counter,
 *   so a trip that was ended, evicted and re-opened never re-issues an epoch.
 *   Once a trip's state is dropped (tombstone evicted, `deleteTrip`), frames
 *   for any trip without session state need an epoch above the highest
 *   dropped one; a late frame of a forgotten trip is `stale_epoch`.
 * - De-duplication: within a session, a frame must have a higher `sequence`
 *   (or, without sequences, a later `timestampMs`) than the last one.
 * - Backpressure: every subscriber owns a bounded ring buffer; a stalled UI
 *   loses the oldest frames instead of leaking memory.
 * - Cleanup: `AbortSignal`, `return()` (also called by `break` in `for await`),
 *   `endTrip()` and `close()` all release listeners and pending promises.
 *   Trips that only ever had subscribers are forgotten when the last one leaves.
 */
export class TripStreamRegistry<TData = GpsFix> {
  readonly #trips = new Map<string, TripState<TData>>();
  readonly #closedOrder: string[] = [];
  readonly #defaultBuffer: number;
  readonly #maxClosedTrips: number;
  /** Highest epoch ever issued or observed, across every trip (evicted ones included). */
  #epochHighWater = 0;
  /**
   * Highest epoch of any trip whose state was dropped (tombstone evicted or
   * `deleteTrip`). A frame for a trip without session state must carry a
   * higher epoch, so a stale frame cannot resurrect a forgotten trip.
   */
  #forgottenMaxEpoch = 0;
  readonly #release = (sub: Subscription<TData>): void => {
    const state = this.#trips.get(sub.tripId);
    if (state === undefined || !state.subscribers.delete(sub)) return;
    if (state.subscribers.size === 0 && isPristine(state)) this.#trips.delete(sub.tripId);
  };
  #closed = false;

  constructor(options: TripStreamRegistryOptions = {}) {
    this.#defaultBuffer = options.defaultMaxBufferSize ?? 64;
    this.#maxClosedTrips = options.maxClosedTrips ?? 1024;
    assertInteger(this.#defaultBuffer, 'defaultMaxBufferSize', 1, 1_000_000);
    assertInteger(this.#maxClosedTrips, 'maxClosedTrips', 0, 10_000_000);
  }

  /**
   * Starts a new session for `tripId` (for example after a WebSocket
   * reconnect) and returns its epoch. Frames from earlier epochs are dropped
   * from now on. Re-opens a trip ended with `endTrip`.
   *
   * Epochs come from a registry-wide counter that only ever increases, so the
   * returned epoch is greater than every epoch this registry has issued or
   * accepted, for any trip, even after the trip's tombstone was evicted.
   * Throws once the counter would pass `Number.MAX_SAFE_INTEGER`.
   */
  beginSession(tripId: string): number {
    this.#assertOpen();
    assertTripId(tripId);
    const existing = this.#trips.get(tripId);
    const next = Math.max(this.#epochHighWater, existing?.epoch ?? 0) + 1;
    if (!Number.isSafeInteger(next)) {
      throw invalidArgument('session epoch space exhausted (Number.MAX_SAFE_INTEGER reached)');
    }
    const state = this.#getOrCreate(tripId, 0);
    if (state.closed) {
      state.closed = false;
      const i = this.#closedOrder.indexOf(tripId);
      if (i >= 0) this.#closedOrder.splice(i, 1);
    }
    this.#advance(state, next);
    this.#epochHighWater = next;
    return next;
  }

  /** The current epoch of a trip, or `undefined` when the trip is unknown. */
  currentEpoch(tripId: string): number | undefined {
    return this.#trips.get(tripId)?.epoch;
  }

  /**
   * Validates, de-duplicates and fans out one frame. Never throws for bad
   * frames, and a rejected frame never changes any state.
   *
   * The envelope (`tripId`, `sessionEpoch`, `sequence`, `timestampMs`, `data`)
   * is copied into a frozen frame first, so mutating the object you passed in
   * afterwards cannot alter buffered frames or bypass epoch fencing. `data`
   * itself is shared by reference: do not mutate it after publishing.
   *
   * A frame for a trip the registry holds no session for (never seen, only
   * subscribed to, or forgotten after its tombstone was evicted or
   * `deleteTrip`) is rejected with `stale_epoch` unless its epoch is above
   * every epoch of a forgotten trip. Epochs from `beginSession` always are.
   */
  publish(input: TripUpdate<TData>): PublishResult {
    if (this.#closed) return { accepted: false, reason: 'registry_closed' };
    const update = snapshotUpdate<TData>(input);
    if (update === null) return { accepted: false, reason: 'invalid' };
    // Reading the envelope may run caller code (getters, proxies) that closed the registry.
    if (this.#closed) return { accepted: false, reason: 'registry_closed' };
    let state = this.#trips.get(update.tripId);
    if ((state === undefined || isPristine(state)) && update.sessionEpoch <= this.#forgottenMaxEpoch) {
      return { accepted: false, reason: 'stale_epoch' };
    }
    if (state === undefined) state = this.#getOrCreate(update.tripId, update.sessionEpoch);
    if (state.closed) return { accepted: false, reason: 'trip_closed' };
    if (update.sessionEpoch < state.epoch) return { accepted: false, reason: 'stale_epoch' };
    if (update.sessionEpoch > state.epoch) this.#advance(state, update.sessionEpoch);
    if (update.sessionEpoch > this.#epochHighWater) this.#epochHighWater = update.sessionEpoch;

    if (update.sequence !== undefined) {
      if (state.lastSequence !== null && update.sequence <= state.lastSequence) {
        return { accepted: false, reason: 'duplicate' };
      }
    } else if (state.lastTimestampMs !== null && update.timestampMs <= state.lastTimestampMs) {
      return { accepted: false, reason: 'duplicate' };
    }
    if (update.sequence !== undefined) state.lastSequence = update.sequence;
    if (state.lastTimestampMs === null || update.timestampMs > state.lastTimestampMs) {
      state.lastTimestampMs = update.timestampMs;
    }
    state.latest = update;

    let deliveredTo = 0;
    // push() never mutates the set synchronously (waiters resume in a microtask).
    for (const subscriber of state.subscribers) {
      subscriber.push(update);
      deliveredTo++;
    }
    return { accepted: true, deliveredTo };
  }

  /**
   * Subscribes to a trip. Only frames accepted after this call are yielded,
   * unless `replayLatest` is set. Subscribing to an ended trip, a closed
   * registry or with an already-aborted signal yields a finished iterator.
   */
  subscribe(tripId: string, options: SubscribeOptions = {}): TripSubscription<TData> {
    assertTripId(tripId);
    const capacity = options.maxBufferSize ?? this.#defaultBuffer;
    assertInteger(capacity, 'maxBufferSize', 1, 1_000_000);
    const detached: TripState<TData> = {
      epoch: 0,
      lastSequence: null,
      lastTimestampMs: null,
      latest: null,
      closed: true,
      subscribers: new Set(),
    };
    const existing = this.#closed ? undefined : this.#trips.get(tripId);
    const finished = this.#closed || existing?.closed === true || options.signal?.aborted === true;
    if (finished) {
      const sub = new Subscription<TData>(tripId, existing ?? detached, capacity, undefined, noop);
      void sub.return();
      return sub;
    }
    const state = existing ?? this.#getOrCreate(tripId, 0);
    const sub = new Subscription<TData>(tripId, state, capacity, options.signal, this.#release);
    state.subscribers.add(sub);
    if (options.replayLatest === true && state.latest !== null && state.latest.sessionEpoch === state.epoch) {
      sub.push(state.latest);
    }
    return sub;
  }

  /**
   * Ends a trip: subscribers drain what they have buffered and then finish.
   * Late frames are rejected with `trip_closed` until `beginSession` re-opens it.
   */
  endTrip(tripId: string): void {
    const state = this.#trips.get(tripId);
    if (state === undefined || state.closed) return;
    state.closed = true;
    state.latest = null;
    for (const sub of [...state.subscribers]) sub.end();
    state.subscribers.clear();
    this.#closedOrder.push(tripId);
    while (this.#closedOrder.length > this.#maxClosedTrips) {
      const evicted = this.#closedOrder.shift();
      if (evicted !== undefined) this.#forget(evicted);
    }
  }

  /** Ends a trip and forgets it entirely (no tombstone). */
  deleteTrip(tripId: string): void {
    this.endTrip(tripId);
    this.#forget(tripId);
    const i = this.#closedOrder.indexOf(tripId);
    if (i >= 0) this.#closedOrder.splice(i, 1);
  }

  /** Snapshot of one trip's stream state. */
  getTripState(tripId: string): TripStreamState | undefined {
    const s = this.#trips.get(tripId);
    if (s === undefined) return undefined;
    return {
      sessionEpoch: s.epoch,
      subscriberCount: s.subscribers.size,
      closed: s.closed,
      lastSequence: s.lastSequence,
      lastTimestampMs: s.lastTimestampMs,
    };
  }

  /** Number of trips currently held in memory (live, subscribed or tombstoned). */
  get tripCount(): number {
    return this.#trips.size;
  }

  /** Ends every trip and rejects all further frames. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const state of this.#trips.values()) {
      for (const sub of [...state.subscribers]) sub.end();
      state.subscribers.clear();
    }
    this.#trips.clear();
    this.#closedOrder.length = 0;
  }

  get closed(): boolean {
    return this.#closed;
  }

  #assertOpen(): void {
    if (this.#closed) throw invalidArgument('TripStreamRegistry is closed');
  }

  /** Drops a trip's state and raises the fence for trips without session state. */
  #forget(tripId: string): void {
    const state = this.#trips.get(tripId);
    if (state === undefined) return;
    if (state.epoch > this.#forgottenMaxEpoch) this.#forgottenMaxEpoch = state.epoch;
    this.#trips.delete(tripId);
  }

  #getOrCreate(tripId: string, epoch: number): TripState<TData> {
    let state = this.#trips.get(tripId);
    if (state === undefined) {
      state = {
        epoch,
        lastSequence: null,
        lastTimestampMs: null,
        latest: null,
        closed: false,
        subscribers: new Set(),
      };
      this.#trips.set(tripId, state);
    }
    return state;
  }

  #advance(state: TripState<TData>, epoch: number): void {
    state.epoch = epoch;
    state.lastSequence = null;
    state.lastTimestampMs = null;
    state.latest = null;
  }
}

function assertTripId(tripId: unknown): asserts tripId is string {
  if (typeof tripId !== 'string' || tripId.length === 0 || tripId.length > MAX_TRIP_ID_LENGTH) {
    throw invalidArgument(`tripId must be a non-empty string of at most ${String(MAX_TRIP_ID_LENGTH)} characters`);
  }
}

function noop(): void {}

/** A trip entry that carries no session, tombstone or de-duplication state. */
function isPristine<TData>(state: TripState<TData>): boolean {
  return (
    !state.closed &&
    state.epoch === 0 &&
    state.lastSequence === null &&
    state.lastTimestampMs === null &&
    state.latest === null
  );
}

/**
 * Reads every envelope field exactly once (getters included), validates the
 * copy and returns it frozen, or `null` when the frame is invalid. A frame
 * must carry a `data` payload other than `undefined`.
 */
function snapshotUpdate<TData>(input: unknown): TripUpdate<TData> | null {
  if (typeof input !== 'object' || input === null) return null;
  let tripId: unknown;
  let sessionEpoch: unknown;
  let sequence: unknown;
  let timestampMs: unknown;
  let data: unknown;
  let hasData: boolean;
  try {
    const u = input as Partial<Record<keyof TripUpdate<unknown>, unknown>>;
    tripId = u.tripId;
    sessionEpoch = u.sessionEpoch;
    sequence = u.sequence;
    timestampMs = u.timestampMs;
    hasData = 'data' in input;
    data = u.data;
  } catch {
    return null; // A throwing getter or proxy trap is an invalid frame, not a crash.
  }
  if (typeof tripId !== 'string' || tripId.length === 0 || tripId.length > MAX_TRIP_ID_LENGTH) return null;
  if (typeof sessionEpoch !== 'number' || !Number.isSafeInteger(sessionEpoch) || sessionEpoch < 0) return null;
  if (sequence !== undefined && (typeof sequence !== 'number' || !Number.isSafeInteger(sequence))) return null;
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) return null;
  if (!hasData || data === undefined) return null;
  const frame: TripUpdate<TData> =
    sequence === undefined
      ? { tripId, sessionEpoch, timestampMs, data: data as TData }
      : { tripId, sessionEpoch, sequence, timestampMs, data: data as TData };
  return Object.freeze(frame);
}
