import { Redis } from 'ioredis';
import { env } from '../config/env.js';

export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 2,
  enableReadyCheck: true,
  lazyConnect: true,
});

redis.on('error', (err) => {
  if (env.NODE_ENV !== 'test') {
    console.error('[Redis] connection error:', err.message);
  }
});

/**
 * Dedicated Redis client for Pub/Sub subscriptions.
 * ioredis connections in subscriber mode cannot issue regular commands.
 */
export function createSubscriber(): Redis {
  const sub = redis.duplicate({ lazyConnect: true });
  sub.on('error', (err) => {
    if (env.NODE_ENV !== 'test') {
      console.error('[Redis Subscriber] error:', err.message);
    }
  });
  return sub;
}

export async function checkRedisHealth(): Promise<boolean> {
  try {
    const res = await redis.ping();
    return res === 'PONG';
  } catch {
    return false;
  }
}
