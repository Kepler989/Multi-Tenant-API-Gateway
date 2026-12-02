import Fastify from 'fastify';
import cors from '@fastify/cors';

interface ChaosConfig {
  delayMs: number;
  failureRate: number;
  statusCode: number;
}

const chaos: ChaosConfig = {
  delayMs: 25,
  failureRate: 0,
  statusCode: 500,
};

const orders = [
  { id: 'ord_1001', item: 'Enterprise Plan', amount: 49900, currency: 'USD', status: 'paid' },
  { id: 'ord_1002', item: 'API Add-on Pack', amount: 9900, currency: 'USD', status: 'processing' },
];

const users = [
  { id: 'usr_01', email: 'alice@acme.io', role: 'admin' },
  { id: 'usr_02', email: 'bob@betalabs.dev', role: 'developer' },
];

export async function buildMockUpstream() {
  const app = Fastify({ logger: true });

  await app.register(cors, { origin: true });

  app.get('/health', async () => ({
    status: 'ok',
    service: 'mock-upstream',
    chaos,
  }));

  app.get('/chaos', async () => chaos);

  app.post<{ Body: Partial<ChaosConfig> }>('/chaos', async (request) => {
    const body = request.body ?? {};
    if (typeof body.delayMs === 'number' && body.delayMs >= 0) {
      chaos.delayMs = Math.min(15000, body.delayMs);
    }
    if (typeof body.failureRate === 'number') {
      chaos.failureRate = Math.max(0, Math.min(1, body.failureRate));
    }
    if (typeof body.statusCode === 'number' && body.statusCode >= 400) {
      chaos.statusCode = body.statusCode;
    }
    return { updated: true, chaos };
  });

  async function applyChaos(reply: { code: (s: number) => { send: (b: unknown) => unknown } }) {
    if (chaos.delayMs > 0) {
      const jitter = Math.floor(Math.random() * Math.min(20, chaos.delayMs + 1));
      await new Promise((r) => setTimeout(r, chaos.delayMs + jitter));
    }
    if (chaos.failureRate > 0 && Math.random() < chaos.failureRate) {
      return reply.code(chaos.statusCode).send({
        error: 'upstream_fault_injected',
        message: `Simulated upstream failure (${chaos.statusCode})`,
      });
    }
    return null;
  }

  app.get('/orders', async (request, reply) => {
    const failed = await applyChaos(reply);
    if (failed) return failed;
    return {
      tenant_id: request.headers['x-tenant-id'] ?? null,
      request_id: request.headers['x-request-id'] ?? null,
      orders,
    };
  });

  app.post('/orders', async (request, reply) => {
    const failed = await applyChaos(reply);
    if (failed) return failed;
    const payload = (request.body as Record<string, unknown>) ?? {};
    const newOrder = {
      id: `ord_${Date.now()}`,
      ...payload,
      status: 'created',
    };
    return reply.code(201).send({
      tenant_id: request.headers['x-tenant-id'] ?? null,
      order: newOrder,
    });
  });

  app.get('/users', async (request, reply) => {
    const failed = await applyChaos(reply);
    if (failed) return failed;
    return {
      tenant_id: request.headers['x-tenant-id'] ?? null,
      request_id: request.headers['x-request-id'] ?? null,
      users,
    };
  });

  return app;
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.js'));

if (isDirectRun) {
  const port = Number(process.env.PORT ?? process.env.MOCK_UPSTREAM_PORT ?? 9000);
  buildMockUpstream()
    .then((app) => app.listen({ port, host: '0.0.0.0' }))
    .then((addr) => {
      console.log(`Mock upstream listening on ${addr}`);
    })
    .catch((err) => {
      console.error('Failed to start mock upstream:', err);
      process.exit(1);
    });
}
