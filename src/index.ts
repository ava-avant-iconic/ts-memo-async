/**
 * ts-memo-async — Type-safe async memoization with TTL, stale-while-revalidate,
 * and in-flight promise deduplication.
 *
 * @packageDocumentation
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A serialisable cache key (string, number, or boolean). */
export type MemoKey = string | number | boolean;

/** Configuration options for {@link MemoAsync}. */
export interface MemoAsyncOptions<V> {
  /** Time-to-live in milliseconds. Entries older than this are considered stale. */
  ttl: number;

  /**
   * Enable stale-while-revalidate behaviour.
   * When `true`, a stale value is returned immediately while the resolver
   * runs in the background to refresh the cache entry.
   * @default false
   */
  staleWhileRevalidate?: boolean;

  /**
   * Maximum number of entries to keep. When exceeded the oldest entry is evicted.
   * Set to `0` or `Infinity` for unlimited.
   * @default Infinity
   */
  maxSize?: number;

  /**
   * Custom key serializer. Defaults to `String(key)`.
   * Useful when your keys are objects or arrays.
   */
  keySerializer?: (key: MemoKey) => string;

  /**
   * Callback invoked when an entry is evicted from the cache.
   */
  onEvict?: (entry: CacheEntry<V>) => void;
}

/** Internal representation of a cached entry. */
export interface CacheEntry<V> {
  /** The serialised cache key. */
  readonly key: string;
  /** The cached value. */
  value: V;
  /** Timestamp (ms since epoch) when this entry was created. */
  createdAt: number;
  /** Timestamp (ms since epoch) when this entry was last validated. */
  updatedAt: number;
  /** Number of times this entry has been read from cache. */
  hits: number;
}

/** Read-only snapshot returned by {@link MemoAsync.stats}. */
export interface CacheStats {
  /** Total entries currently stored. */
  size: number;
  /** Number of times a value was served from cache. */
  hits: number;
  /** Number of times the resolver had to be called. */
  misses: number;
  /** Number of entries evicted due to `maxSize` or manual clear. */
  evictions: number;
  /** Number of currently in-flight resolver calls. */
  pendingResolves: number;
}

/** Resolver function signature. */
export type ResolverFn<V> = (key: MemoKey) => Promise<V>;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const defaultSerializer = (key: MemoKey): string => String(key);
const now = (): number => Date.now();

// ---------------------------------------------------------------------------
// MemoAsync class
// ---------------------------------------------------------------------------

/**
 * A type-safe, generic async memoisation cache.
 *
 * Features:
 * - Per-entry TTL with millisecond precision
 * - Stale-while-revalidate mode for zero-latency reads
 * - In-flight promise deduplication (thundering-herd protection)
 * - Optional bounded size with LRU-style eviction
 * - Cache statistics for monitoring
 *
 * @typeParam V — The type of cached values.
 *
 * @example
 * ```ts
 * import { MemoAsync } from 'ts-memo-async';
 *
 * const userCache = new MemoAsync<string>(async (id) => {
 *   const res = await fetch(`/api/users/${id}`);
 *   return res.text();
 * }, { ttl: 60_000, staleWhileRevalidate: true });
 *
 * const name = await userCache.get('user-42');
 * ```
 */
export class MemoAsync<V> {
  private readonly cache = new Map<string, CacheEntry<V>>();
  private readonly pending = new Map<string, Promise<V>>();

  private readonly resolver: ResolverFn<V>;
  private readonly ttl: number;
  private readonly swr: boolean;
  private readonly maxSize: number;
  private readonly serializeKey: (key: MemoKey) => string;
  private readonly onEvict?: (entry: CacheEntry<V>) => void;

  // stats counters
  private _hits = 0;
  private _misses = 0;
  private _evictions = 0;

  constructor(resolver: ResolverFn<V>, options: MemoAsyncOptions<V>) {
    if (options.ttl <= 0) {
      throw new RangeError('ttl must be a positive number');
    }
    this.resolver = resolver;
    this.ttl = options.ttl;
    this.swr = options.staleWhileRevalidate ?? false;
    this.maxSize = options.maxSize ?? Infinity;
    this.serializeKey = options.keySerializer ?? defaultSerializer;
    this.onEvict = options.onEvict;
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  /**
   * Retrieve a cached value, calling the resolver if necessary.
   * Deduplicates concurrent requests for the same key.
   */
  async get(key: MemoKey): Promise<V> {
    const sk = this.serializeKey(key);
    const entry = this.cache.get(sk);

    if (entry !== undefined) {
      const age = now() - entry.updatedAt;

      if (age < this.ttl) {
        // Fresh — return immediately
        entry.hits++;
        this._hits++;
        return entry.value;
      }

      if (this.swr) {
        // Stale-while-revalidate: return stale + refresh in background
        entry.hits++;
        this._hits++;
        this.#backgroundRefresh(sk, key);
        return entry.value;
      }
    }

    // Miss or expired (non-SWR)
    return this.#resolve(sk, key);
  }

  /**
   * Manually set a value in the cache, bypassing the resolver.
   * Resets the TTL timer for this entry.
   */
  set(key: MemoKey, value: V): void {
    const sk = this.serializeKey(key);
    const ts = now();
    const existing = this.cache.get(sk);

    if (existing) {
      existing.value = value;
      existing.updatedAt = ts;
      existing.hits = 0;
    } else {
      this.cache.set(sk, {
        key: sk,
        value,
        createdAt: ts,
        updatedAt: ts,
        hits: 0,
      });
      this.#enforceSizeLimit();
    }
  }

  /**
   * Invalidate a single cache entry.
   * @returns `true` if an entry was removed, `false` otherwise.
   */
  invalidate(key: MemoKey): boolean {
    const sk = this.serializeKey(key);
    const entry = this.cache.get(sk);
    if (entry) {
      this.cache.delete(sk);
      this.onEvict?.(entry);
      this._evictions++;
      return true;
    }
    return false;
  }

  /**
   * Invalidate entries matching a predicate.
   * @returns Number of entries removed.
   */
  invalidateWhere(predicate: (entry: CacheEntry<V>) => boolean): number {
    let count = 0;
    for (const [sk, entry] of this.cache) {
      if (predicate(entry)) {
        this.cache.delete(sk);
        this.onEvict?.(entry);
        this._evictions++;
        count++;
      }
    }
    return count;
  }

  /** Clear all entries from the cache. */
  clear(): void {
    for (const [, entry] of this.cache) {
      this.onEvict?.(entry);
      this._evictions++;
    }
    this.cache.clear();
    this.pending.clear();
  }

  /** Return a snapshot of cache statistics. */
  stats(): CacheStats {
    return {
      size: this.cache.size,
      hits: this._hits,
      misses: this._misses,
      evictions: this._evictions,
      pendingResolves: this.pending.size,
    };
  }

  /**
   * Check whether a key exists and is still fresh (within TTL).
   */
  has(key: MemoKey): boolean {
    const sk = this.serializeKey(key);
    const entry = this.cache.get(sk);
    return entry !== undefined && now() - entry.updatedAt < this.ttl;
  }

  // -----------------------------------------------------------------------
  // Private helpers
  // -----------------------------------------------------------------------

  /** Deduplicated resolver call. */
  #resolve(sk: string, rawKey: MemoKey): Promise<V> {
    const pending = this.pending.get(sk);
    if (pending) return pending;

    const promise = this.resolver(rawKey)
      .then((value) => {
        const ts = now();
        const existing = this.cache.get(sk);
        if (existing) {
          existing.value = value;
          existing.updatedAt = ts;
        } else {
          this.cache.set(sk, {
            key: sk,
            value,
            createdAt: ts,
            updatedAt: ts,
            hits: 0,
          });
          this.#enforceSizeLimit();
        }
        this._misses++;
        return value;
      })
      .finally(() => {
        this.pending.delete(sk);
      });

    this.pending.set(sk, promise);
    return promise;
  }

  /** Fire-and-forget background refresh for SWR. */
  #backgroundRefresh(sk: string, rawKey: MemoKey): void {
    if (this.pending.has(sk)) return;
    this.#resolve(sk, rawKey).catch(() => {
      // Swallow — the stale value was already returned to the caller.
    });
  }

  /** Evict oldest entries when the cache exceeds maxSize. */
  #enforceSizeLimit(): void {
    if (this.maxSize <= 0 || this.maxSize === Infinity) return;
    while (this.cache.size > this.maxSize) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        const entry = this.cache.get(oldest);
        this.cache.delete(oldest);
        if (entry) {
          this.onEvict?.(entry);
          this._evictions++;
        }
      }
    }
  }
}
