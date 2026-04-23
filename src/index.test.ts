import { MemoAsync } from './index';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MemoAsync', () => {
  // ---- Construction ----
  it('throws on non-positive TTL', () => {
    expect(() => new MemoAsync(async () => 'x', { ttl: 0 })).toThrow(RangeError);
    expect(() => new MemoAsync(async () => 'x', { ttl: -100 })).toThrow(RangeError);
  });

  // ---- Basic caching ----
  it('caches a resolved value and returns it on subsequent gets', async () => {
    const resolver = jest.fn(async (key: string | number | boolean) => `value-${key}`);
    const cache = new MemoAsync<string>(resolver, { ttl: 10_000 });

    const v1 = await cache.get('a');
    const v2 = await cache.get('a');

    expect(v1).toBe('value-a');
    expect(v2).toBe('value-a');
    expect(resolver).toHaveBeenCalledTimes(1);
  });

  it('calls the resolver once for each unique key', async () => {
    const resolver = jest.fn(async (key: string | number | boolean) => `v-${key}`);
    const cache = new MemoAsync<string>(resolver, { ttl: 10_000 });

    await Promise.all([cache.get('x'), cache.get('y'), cache.get('z')]);
    expect(resolver).toHaveBeenCalledTimes(3);
  });

  // ---- In-flight deduplication ----
  it('deduplicates concurrent requests for the same key', async () => {
    let callCount = 0;
    const resolver = jest.fn(async (key: string | number | boolean) => {
      callCount++;
      await wait(50);
      return `v-${key}`;
    });
    const cache = new MemoAsync<string>(resolver, { ttl: 10_000 });

    const [r1, r2, r3] = await Promise.all([
      cache.get('dup'),
      cache.get('dup'),
      cache.get('dup'),
    ]);

    expect(r1).toBe('v-dup');
    expect(r2).toBe('v-dup');
    expect(r3).toBe('v-dup');
    expect(callCount).toBe(1);
  });

  // ---- TTL expiry ----
  it('re-resolves after TTL expires', async () => {
    jest.useFakeTimers();
    const resolver = jest.fn(async () => 'fresh');
    const cache = new MemoAsync<string>(resolver, { ttl: 100 });

    await cache.get('k');
    expect(resolver).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(50);
    await cache.get('k');
    expect(resolver).toHaveBeenCalledTimes(1); // still fresh

    jest.advanceTimersByTime(60);
    await Promise.resolve();
    await cache.get('k');
    expect(resolver).toHaveBeenCalledTimes(2); // expired, re-resolve

    jest.useRealTimers();
  });

  // ---- Stale-while-revalidate ----
  it('returns stale value immediately while refreshing in SWR mode', async () => {
    jest.useFakeTimers();
    let invocation = 0;
    const resolver = jest.fn(async () => {
      invocation++;
      return `v${invocation}`;
    });
    const cache = new MemoAsync<string>(resolver, { ttl: 100, staleWhileRevalidate: true });

    // Prime the cache
    const first = await cache.get('swr');
    expect(first).toBe('v1');

    // Advance past TTL
    jest.advanceTimersByTime(150);

    // This should return stale (v1) and trigger a background refresh
    const stale = await cache.get('swr');
    expect(stale).toBe('v1');

    // Flush background promise
    await jest.runAllTimersAsync();

    // Next call should see the refreshed value
    const fresh = await cache.get('swr');
    expect(fresh).toBe('v2');

    jest.useRealTimers();
  });

  // ---- Manual set ----
  it('set() stores a value without calling the resolver', async () => {
    const resolver = jest.fn(async () => 'should-not-see');
    const cache = new MemoAsync<string>(resolver, { ttl: 10_000 });

    cache.set('manual', 'injected');
    const val = await cache.get('manual');

    expect(val).toBe('injected');
    expect(resolver).not.toHaveBeenCalled();
  });

  // ---- Invalidation ----
  it('invalidate() removes a specific entry', async () => {
    const resolver = jest.fn(async (k: string | number | boolean) => `v-${k}`);
    const cache = new MemoAsync<string>(resolver, { ttl: 10_000 });

    await cache.get('a');
    expect(cache.invalidate('a')).toBe(true);
    expect(cache.invalidate('nope')).toBe(false);

    await cache.get('a');
    expect(resolver).toHaveBeenCalledTimes(2); // re-resolved after invalidation
  });

  it('invalidateWhere() removes entries matching a predicate', async () => {
    const resolver = jest.fn(async (k: string | number | boolean) => `v-${k}`);
    const cache = new MemoAsync<string>(resolver, { ttl: 10_000 });

    cache.set('keep', 'yes');
    cache.set('remove-1', 'no');
    cache.set('remove-2', 'no');

    const removed = cache.invalidateWhere((e) => (e.value as string).startsWith('no'));
    expect(removed).toBe(2);
    expect(cache.has('keep')).toBe(true);
    expect(cache.has('remove-1')).toBe(false);
  });

  // ---- has() ----
  it('has() returns true only for fresh entries', async () => {
    const resolver = jest.fn(async () => 'v');
    const cache = new MemoAsync<string>(resolver, { ttl: 50 });

    await cache.get('k');
    expect(cache.has('k')).toBe(true);

    jest.useFakeTimers();
    jest.advanceTimersByTime(60);
    expect(cache.has('k')).toBe(false);
    jest.useRealTimers();
  });

  // ---- clear() ----
  it('clear() removes all entries', async () => {
    const resolver = jest.fn(async (k: string | number | boolean) => `v-${k}`);
    const cache = new MemoAsync<string>(resolver, { ttl: 10_000 });

    await Promise.all([cache.get('a'), cache.get('b')]);
    expect(cache.stats().size).toBe(2);

    cache.clear();
    expect(cache.stats().size).toBe(0);
  });

  // ---- Stats ----
  it('tracks hits, misses, evictions correctly', async () => {
    const resolver = jest.fn(async (k: string | number | boolean) => `v-${k}`);
    const cache = new MemoAsync<string>(resolver, { ttl: 10_000 });

    await cache.get('s');   // miss
    await cache.get('s');   // hit
    await cache.get('s');   // hit
    cache.invalidate('s');  // eviction

    const s = cache.stats();
    expect(s.hits).toBe(2);
    expect(s.misses).toBe(1);
    expect(s.evictions).toBe(1);
  });

  // ---- maxSize ----
  it('evicts oldest entries when maxSize is exceeded', () => {
    const resolver = jest.fn(async (k: string | number | boolean) => `v-${k}`);
    const cache = new MemoAsync<string>(resolver, { ttl: 10_000, maxSize: 2 });

    cache.set('a', '1');
    cache.set('b', '2');
    cache.set('c', '3'); // should evict 'a'

    expect(cache.stats().size).toBe(2);
    expect(cache.has('a')).toBe(false);
    expect(cache.has('b')).toBe(true);
    expect(cache.has('c')).toBe(true);
  });

  // ---- onEvict callback ----
  it('calls onEvict when entries are evicted', () => {
    const evicted: string[] = [];
    const cache = new MemoAsync<string>(async (k) => String(k), {
      ttl: 10_000,
      maxSize: 1,
      onEvict: (entry) => evicted.push(entry.key),
    });

    cache.set('a', '1');
    cache.set('b', '2'); // evicts 'a'

    expect(evicted).toEqual(['a']);
  });

  // ---- Key serializer ----
  it('uses custom keySerializer when provided', async () => {
    const resolver = jest.fn(async (k: string | number | boolean) => Number(k) * 2);
    const cache = new MemoAsync<number>(resolver, {
      ttl: 10_000,
      keySerializer: (k) => `ns:${k}`,
    });

    expect(await cache.get(42)).toBe(84);
    expect(resolver).toHaveBeenCalledWith(42); // raw key passed to resolver
  });

  // ---- Different key types ----
  it('handles number and boolean keys', async () => {
    const resolver = jest.fn(async (k: string | number | boolean) => String(k));
    const cache = new MemoAsync<string>(resolver, { ttl: 10_000 });

    expect(await cache.get(99)).toBe('99');
    expect(await cache.get(true)).toBe('true');
    expect(await cache.get(false)).toBe('false');
    expect(resolver).toHaveBeenCalledTimes(3);
  });
});
