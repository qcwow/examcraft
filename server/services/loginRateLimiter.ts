interface AttemptBucket {
  failures: number;
  windowStartMs: number;
  lockedUntilMs: number;
}

const accountBuckets = new Map<string, AttemptBucket>();
const ipBuckets = new Map<string, AttemptBucket>();

function getConfig() {
  return {
    windowMs: Math.max(1000, Number(process.env.LOGIN_RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000),
    maxAccountFailures: Math.max(2, Number(process.env.LOGIN_RATE_LIMIT_MAX_ATTEMPTS) || 8),
    maxIpFailures: Math.max(5, Number(process.env.LOGIN_RATE_LIMIT_IP_MAX) || 25),
    baseBackoffMs: Math.max(500, Number(process.env.LOGIN_RATE_LIMIT_BASE_BACKOFF_MS) || 2000),
    maxLockoutMs: Math.max(2000, Number(process.env.LOGIN_RATE_LIMIT_LOCKOUT_MS) || 15 * 60 * 1000),
  };
}

function getBucket(map: Map<string, AttemptBucket>, key: string, nowMs: number, windowMs: number): AttemptBucket {
  const existing = map.get(key);
  if (!existing || nowMs - existing.windowStartMs > windowMs) {
    const fresh: AttemptBucket = { failures: 0, windowStartMs: nowMs, lockedUntilMs: 0 };
    map.set(key, fresh);
    return fresh;
  }
  return existing;
}

export function checkLoginRateLimit(
  ip: string,
  username: string,
  nowMs = Date.now()
): { allowed: boolean; retryAfterSeconds: number; reason?: string } {
  const cfg = getConfig();
  const cleanIp = ip || 'unknown';
  const accountKey = `${cleanIp}::${username.trim().toLowerCase()}`;

  const ipBucket = ipBuckets.get(cleanIp);
  if (ipBucket && ipBucket.lockedUntilMs > nowMs) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((ipBucket.lockedUntilMs - nowMs) / 1000)),
      reason: 'ip_locked',
    };
  }

  const accBucket = accountBuckets.get(accountKey);
  if (accBucket && accBucket.lockedUntilMs > nowMs) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((accBucket.lockedUntilMs - nowMs) / 1000)),
      reason: 'account_backoff',
    };
  }

  // Prune stale entries occasionally to avoid unbounded growth
  if (accountBuckets.size > 5000) {
    for (const [k, v] of accountBuckets) {
      if (nowMs - v.windowStartMs > cfg.windowMs && v.lockedUntilMs <= nowMs) accountBuckets.delete(k);
    }
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

export function recordLoginFailure(ip: string, username: string, nowMs = Date.now()): {
  failures: number;
  retryAfterSeconds: number;
} {
  const cfg = getConfig();
  const cleanIp = ip || 'unknown';
  const accountKey = `${cleanIp}::${username.trim().toLowerCase()}`;

  const acc = getBucket(accountBuckets, accountKey, nowMs, cfg.windowMs);
  acc.failures += 1;

  let lockMs = 0;
  if (acc.failures >= cfg.maxAccountFailures) {
    lockMs = cfg.maxLockoutMs;
  } else if (acc.failures >= 4) {
    // Exponential backoff starting at 4th failure: 2s, 4s, 8s, 16s...
    lockMs = Math.min(cfg.maxLockoutMs, cfg.baseBackoffMs * 2 ** (acc.failures - 4));
  }
  if (lockMs > 0) {
    acc.lockedUntilMs = Math.max(acc.lockedUntilMs, nowMs + lockMs);
  }

  const ipB = getBucket(ipBuckets, cleanIp, nowMs, cfg.windowMs);
  ipB.failures += 1;
  if (ipB.failures >= cfg.maxIpFailures) {
    ipB.lockedUntilMs = Math.max(ipB.lockedUntilMs, nowMs + cfg.maxLockoutMs);
  }

  const effectiveUntil = Math.max(acc.lockedUntilMs, ipB.lockedUntilMs);
  return {
    failures: acc.failures,
    retryAfterSeconds: effectiveUntil > nowMs ? Math.max(1, Math.ceil((effectiveUntil - nowMs) / 1000)) : 0,
  };
}

export function clearLoginFailures(ip: string, username: string): void {
  const cleanIp = ip || 'unknown';
  accountBuckets.delete(`${cleanIp}::${username.trim().toLowerCase()}`);
}

export function resetLoginRateLimiterForTests(): void {
  accountBuckets.clear();
  ipBuckets.clear();
}
