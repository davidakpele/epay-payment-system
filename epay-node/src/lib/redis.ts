import Redis from "ioredis";

// Optional Redis. If REDIS_URL is missing (e.g. local dev without Redis),
// fall back to an in-memory map so rate limiting / token blacklist still work
// within a single process. On Vercel, set REDIS_URL to an Upstash instance.

interface KV {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    mode?: "EX",
    ttlSeconds?: number,
  ): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  ttl(key: string): Promise<number>;
}

class MemoryKV implements KV {
  private store = new Map<
    string,
    { value: string; expiresAt: number | null }
  >();

  private sweep() {
    const now = Date.now();
    for (const [k, v] of this.store) {
      if (v.expiresAt !== null && v.expiresAt < now) this.store.delete(k);
    }
  }

  async get(key: string) {
    this.sweep();
    return this.store.get(key)?.value ?? null;
  }

  async set(key: string, value: string, mode?: "EX", ttlSeconds?: number) {
    this.store.set(key, {
      value,
      expiresAt:
        mode === "EX" && ttlSeconds ? Date.now() + ttlSeconds * 1000 : null,
    });
    return "OK";
  }

  async del(...keys: string[]) {
    let n = 0;
    for (const k of keys) {
      if (this.store.delete(k)) n++;
    }
    return n;
  }

  async incr(key: string) {
    this.sweep();
    const cur = Number(this.store.get(key)?.value ?? 0) + 1;
    const entry = this.store.get(key);
    this.store.set(key, {
      value: String(cur),
      expiresAt: entry?.expiresAt ?? null,
    });
    return cur;
  }

  async expire(key: string, seconds: number) {
    const entry = this.store.get(key);
    if (entry) {
      entry.expiresAt = Date.now() + seconds * 1000;
      return 1;
    }
    return 0;
  }

  async ttl(key: string) {
    const entry = this.store.get(key);
    if (!entry) return -2;
    if (entry.expiresAt === null) return -1;
    return Math.max(0, Math.floor((entry.expiresAt - Date.now()) / 1000));
  }
}

let client: KV | null = null;

export function kv(): KV {
  if (client) return client;
  const url = process.env.REDIS_URL;
  if (url) {
    const redis = new Redis(url, {
      maxRetriesPerRequest: 2,
      lazyConnect: false,
    });
    redis.on("error", (e) => console.error("[redis]", e.message));
    client = {
      get: (k) => redis.get(k),
      set: (k, v, mode?, ttl?) =>
        mode === "EX" ? redis.set(k, v, "EX", ttl ?? 3600) : redis.set(k, v),
      del: (...k) => redis.del(...k),
      incr: (k) => redis.incr(k),
      expire: (k, s) => redis.expire(k, s),
      ttl: (k) => redis.ttl(k),
    } as KV;
  } else {
    client = new MemoryKV();
  }
  return client;
}
