export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
  maxKeys?: number;
  now?: () => number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

interface BucketEntry {
  timestamps: number[];
}

export class SlidingWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, BucketEntry>();

  constructor(config: RateLimitConfig) {
    this.maxRequests = Math.max(1, config.maxRequests);
    this.windowMs = Math.max(1_000, config.windowMs);
    this.maxKeys = Math.max(64, config.maxKeys ?? 4_096);
    this.now = config.now ?? (() => Date.now());
  }

  check(key: string): RateLimitResult {
    const t = this.now();
    const cutoff = t - this.windowMs;
    const existing = this.buckets.get(key);
    const active = existing ? existing.timestamps.filter((ts) => ts > cutoff) : [];

    if (active.length >= this.maxRequests) {
      this.buckets.set(key, { timestamps: active });
      const oldest = active[0] ?? t;
      const retryMs = Math.max(1_000, oldest + this.windowMs - t);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryMs / 1_000),
      };
    }

    active.push(t);
    if (!existing && this.buckets.size >= this.maxKeys) {
      this.prune(cutoff);
      if (this.buckets.size >= this.maxKeys) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
      }
    }
    this.buckets.set(key, { timestamps: active });
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - active.length),
      retryAfterSeconds: 0,
    };
  }

  reset(): void {
    this.buckets.clear();
  }

  private prune(cutoff: number): void {
    for (const [k, entry] of this.buckets) {
      const kept = entry.timestamps.filter((ts) => ts > cutoff);
      if (kept.length === 0) {
        this.buckets.delete(k);
      } else {
        entry.timestamps = kept;
      }
    }
  }
}

export function extractClientKey(headers: { get(name: string): string | null | undefined }): string {
  const cfIp = headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp.slice(0, 128);
  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const rightmost = parts[parts.length - 1];
    if (rightmost) return rightmost.slice(0, 128);
  }
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 128);
  return "anonymous";
}
