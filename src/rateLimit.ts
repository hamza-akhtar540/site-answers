// Counts requests in fixed windows of a minute. The memory is bounded: past `maxKeys`, a new key is refused until the
// window ends.

export function rateLimit(limit: number, { windowMs = 60_000, maxKeys = 10_000 } = {}) {
  let started = 0;
  let counts = new Map<string, number>();
  return (key: string, now = Date.now()): boolean => {
    if (now - started >= windowMs) {
      started = now;
      counts = new Map();
    }
    const count = (counts.get(key) ?? 0) + 1;
    if (count > limit || (count === 1 && counts.size >= maxKeys)) {
      return false;
    }
    counts.set(key, count);
    return true;
  };
}
