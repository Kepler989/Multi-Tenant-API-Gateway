import { describe, expect, it } from 'vitest';
import { checkSlidingWindowRateLimit } from '../src/ratelimit/slidingWindow.js';

/**
 * In-memory simulator matching SLIDING_WINDOW_LUA ZSET semantics
 * for fast deterministic unit testing without requiring a live Redis server.
 */
function createMockRedisEval() {
  const zsets = new Map<string, Array<{ score: number; member: string }>>();

  return {
    eval: async (
      _script: string,
      _numKeys: number,
      key: string,
      nowStr: string,
      windowStr: string,
      limitStr: string,
      member: string
    ) => {
      const now = Number(nowStr);
      const windowMs = Number(windowStr);
      const limit = Number(limitStr);

      const entries = (zsets.get(key) ?? []).filter(
        (e) => e.score > now - windowMs
      );

      if (entries.length >= limit) {
        entries.sort((a, b) => a.score - b.score);
        zsets.set(key, entries);
        const oldestScore = entries[0]?.score ?? now;
        const resetMs = Math.max(0, oldestScore + windowMs - now);
        return [0, entries.length, resetMs];
      }

      entries.push({ score: now, member });
      zsets.set(key, entries);
      return [1, entries.length, windowMs];
    },
  };
}

describe('slidingWindow rate limiter', () => {
  it('enforces exact limit and recovers as requests slide out of window', async () => {
    const mockRedis = createMockRedisEval();
    const limit = 3;
    const windowMs = 10_000;

    const r1 = await checkSlidingWindowRateLimit('ten-a', limit, windowMs, {
      redisClient: mockRedis,
      nowMs: 1000,
    });
    const r2 = await checkSlidingWindowRateLimit('ten-a', limit, windowMs, {
      redisClient: mockRedis,
      nowMs: 2000,
    });
    const r3 = await checkSlidingWindowRateLimit('ten-a', limit, windowMs, {
      redisClient: mockRedis,
      nowMs: 3000,
    });
    const r4 = await checkSlidingWindowRateLimit('ten-a', limit, windowMs, {
      redisClient: mockRedis,
      nowMs: 4000,
    });

    expect(r1).toMatchObject({ allowed: true, remaining: 2 });
    expect(r2).toMatchObject({ allowed: true, remaining: 1 });
    expect(r3).toMatchObject({ allowed: true, remaining: 0 });
    expect(r4.allowed).toBe(false);
    expect(r4.remaining).toBe(0);
    // Oldest entry was at 1000; slides out at 11000 (7000ms from 4000)
    expect(r4.resetMs).toBe(7000);

    // At t=11001, first request has slid out -> 1 slot available
    const r5 = await checkSlidingWindowRateLimit('ten-a', limit, windowMs, {
      redisClient: mockRedis,
      nowMs: 11001,
    });
    expect(r5.allowed).toBe(true);
    expect(r5.remaining).toBe(0);
  });

  it('respects failOpen=true and failOpen=false when Redis fails', async () => {
    const failingRedis = {
      eval: async () => {
        throw new Error('Redis connection refused');
      },
    };

    const openRes = await checkSlidingWindowRateLimit('ten-b', 10, 60000, {
      redisClient: failingRedis,
      failOpen: true,
    });
    expect(openRes.allowed).toBe(true);
    expect(openRes.failOpenTriggered).toBe(true);

    const closedRes = await checkSlidingWindowRateLimit('ten-b', 10, 60000, {
      redisClient: failingRedis,
      failOpen: false,
    });
    expect(closedRes.allowed).toBe(false);
    expect(closedRes.remaining).toBe(0);
  });
});
