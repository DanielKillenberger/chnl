interface Bucket {
  count: number;
  resetAt: number;
}

const MAX_TRACKED_IPS = 4096;

export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  check(key: string, limit: number, windowMs: number, now = Date.now()): {
    allowed: boolean;
    retryAfterSeconds: number;
  } {
    if (limit <= 0) {
      return { allowed: true, retryAfterSeconds: 0 };
    }

    const existing = this.buckets.get(key);
    if (!existing || now >= existing.resetAt) {
      if (this.buckets.size >= MAX_TRACKED_IPS) {
        for (const [k, v] of this.buckets) {
          if (now >= v.resetAt) {
            this.buckets.delete(k);
          }
        }
        if (this.buckets.size >= MAX_TRACKED_IPS) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey !== undefined) {
            this.buckets.delete(oldestKey);
          }
        }
      }
      this.buckets.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (existing.count >= limit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      return { allowed: false, retryAfterSeconds };
    }

    existing.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }
}
