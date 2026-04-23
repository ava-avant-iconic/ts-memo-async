# ts-memo-async

> Type-safe async memoization with TTL, stale-while-revalidate, and in-flight promise deduplication for TypeScript.

## Features

- ⏱ **TTL-based expiration** — entries auto-expire after a configurable time-to-live
- 🔄 **Stale-while-revalidate** — serve stale responses instantly while refreshing in the background
- 🔒 **In-flight deduplication** — concurrent calls for the same key share a single promise (thundering-herd protection)
- 📏 **Bounded cache** — optional `maxSize` with FIFO eviction
- 📊 **Cache statistics** — hits, misses, evictions, and pending resolves
- 🔑 **Custom key serializers** — support for complex key types
- 🧹 **Manual invalidation** — by key or predicate
- 💪 **Strict TypeScript** — fully typed with `strict` mode, zero `any`

## Install

```bash
npm install ts-memo-async
```

## Quick Start

```typescript
import { MemoAsync } from 'ts-memo-async';

const userCache = new MemoAsync(async (id) => {
  const res = await fetch(`https://api.example.com/users/${id}`);
  return res.json();
}, {
  ttl: 60_000,                    // Cache for 60 seconds
  staleWhileRevalidate: true,     // Serve stale while refreshing
  maxSize: 100,                   // Keep at most 100 entries
});

// First call — resolves and caches
const user = await userCache.get('user-42');

// Second call within TTL — instant cache hit
const cached = await userCache.get('user-42');
```

## API

### `new MemoAsync<V>(resolver, options)`

| Parameter | Type | Description |
|-----------|------|-------------|
| `resolver` | `(key: MemoKey) => Promise<V>` | Async function to call on cache miss |
| `options.ttl` | `number` | Time-to-live in milliseconds (required, must be > 0) |
| `options.staleWhileRevalidate` | `boolean` | Enable SWR mode (default: `false`) |
| `options.maxSize` | `number` | Max cache entries, evicts oldest when exceeded (default: `Infinity`) |
| `options.keySerializer` | `(key) => string` | Custom key serialization (default: `String(key)`) |
| `options.onEvict` | `(entry) => void` | Callback when an entry is evicted |

### Methods

| Method | Returns | Description |
|--------|---------|-------------|
| `get(key)` | `Promise<V>` | Get cached value or resolve and cache |
| `set(key, value)` | `void` | Manually set a cache entry |
| `has(key)` | `boolean` | Check if a fresh entry exists |
| `invalidate(key)` | `boolean` | Remove one entry |
| `invalidateWhere(fn)` | `number` | Remove entries matching predicate |
| `clear()` | `void` | Remove all entries |
| `stats()` | `CacheStats` | Get cache statistics snapshot |

### Types

```typescript
type MemoKey = string | number | boolean;

interface CacheStats {
  size: number;
  hits: number;
  misses: number;
  evictions: number;
  pendingResolves: number;
}

interface CacheEntry<V> {
  readonly key: string;
  value: V;
  createdAt: number;
  updatedAt: number;
  hits: number;
}
```

## License

MIT © [AVA-ICONIC](https://github.com/ava-avant-iconic)
