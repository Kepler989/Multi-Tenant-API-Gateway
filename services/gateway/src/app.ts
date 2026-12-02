import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { CircuitBreakerRegistry } from './circuitbreaker/circuitBreaker.js';
import { env } from './config/env.js';
import { checkPostgresHealth } from './db/pool.js';
import { publishCircuitChange } from './pipeline/logProducer.js';
import { registerProxyRoutes } from './proxy/proxyHandler.js';
import { checkRedisHealth } from './redis/client.js';
import { registerAdminRoutes } from './routes/adminRoutes.js';
import { registerAnalyticsRoutes } from './routes/analyticsRoutes.js';

export interface GatewayAppContext {
  app: FastifyInstance;
  circuitRegistry: CircuitBreakerRegistry;
}

export async function buildApp(options?: {
  logger?: boolean;
}): Promise<GatewayAppContext> {
  const app = Fastify({
    logger: options?.logger ?? env.NODE_ENV !== 'test',
  });

  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'X-API-Key',
      'X-Admin-Secret',
      'X-Request-Id',
    ],
  });

  const circuitRegistry = new CircuitBreakerRegistry((event) => {
    void publishCircuitChange(event);
  });

  app.get('/health', async (_request, reply) => {
    const [pgOk, redisOk] = await Promise.all([
      checkPostgresHealth(),
      checkRedisHealth(),
    ]);
    const ok = pgOk && redisOk;
    return reply.code(ok ? 200 : 503).send({
      status: ok ? 'ok' : 'degraded',
      postgres: pgOk ? 'up' : 'down',
      redis: redisOk ? 'up' : 'down',
      timestamp: new Date().toISOString(),
    });
  });

  await registerAdminRoutes(app, circuitRegistry);
  await registerAnalyticsRoutes(app);
  await registerProxyRoutes(app, circuitRegistry);

  return { app, circuitRegistry };
}
