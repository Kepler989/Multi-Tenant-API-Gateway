import crypto from 'node:crypto';
import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { redis as defaultRedis } from '../redis/client.js';

export const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)

if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local resetMs = window
  if oldest[2] then
    resetMs = math.max(0, (tonumber(oldest[2]) + window) - now)
  end
  return {0, count, resetMs}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window)
return {1, count + 1, window}
`;

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetMs: number;
  failOpenTriggered?: boolean;
}

export async function checkSlidingWindowRateLimit(
  tenantId: string,
  limit: number,
  windowMs: number,
  options?: {
    redisClient?: Pick<Redis, 'eval'>;
    failOpen?: boolean;
    nowMs?: number;
  }
): Promise<RateLimitResult> {
  const client = options?.redisClient ?? defaultRedis;
  const failOpen = options?.failOpen ?? env.RATE_LIMIT_FAIL_OPEN;
  const now = options?.nowMs ?? Date.now();
  const key = `rl:sw:${tenantId}`;
  const member = `${now}:${crypto.randomUUID()}`;

  try {
    const raw = (await client.eval(
      SLIDING_WINDOW_LUA,
      1,
      key,
      String(now),
      String(windowMs),
      String(limit),
      member
    )) as [number, number, number];

    const allowed = Number(raw[0]) === 1;
    const currentCount = Number(raw[1]);
    const resetMs = Number(raw[2]);

    return {
      allowed,
      limit,
      remaining: Math.max(0, limit - currentCount),
      resetMs,
    };
  } catch (err) {
    if (failOpen) {
      if (env.NODE_ENV !== 'test') {
        console.warn(
          '[RateLimit] Redis error, failing open:',
          err instanceof Error ? err.message : err
        );
      }
      return {
        allowed: true,
        limit,
        remaining: limit,
        resetMs: windowMs,
        failOpenTriggered: true,
      };
    }

    return {
      allowed: false,
      limit,
      remaining: 0,
      resetMs: windowMs,
    };
  }
}
