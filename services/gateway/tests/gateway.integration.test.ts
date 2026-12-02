import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashApiKey } from '../src/auth/apiKeyService.js';
import { pool } from '../src/db/pool.js';
import { invalidateUpstreamCache } from '../src/proxy/proxyHandler.js';
import { redis } from '../src/redis/client.js';

describe('API Gateway End-to-End Integration', () => {
  const validRawKey = 'gw_live_' + 'a'.repeat(48);
  const validKeyHash = hashApiKey(validRawKey);
  let upstreamMode: 'ok' | 'fail500' = 'ok';
  let upstreamUrl = '';
  let mockUpstream: ReturnType<typeof Fastify>;
  let gatewayCtx: Awaited<ReturnType<typeof buildApp>>;

  // In-memory sliding-window tracker for mocked redis.eval
  let windowCount = 0;
  const xaddCalls: string[] = [];

  beforeAll(async () => {
    mockUpstream = Fastify();
    mockUpstream.get('/orders', async (_req, reply) => {
      if (upstreamMode === 'fail500') {
        return reply.code(500).send({ error: 'simulated_failure' });
      }
      return { ok: true, items: ['order-1'] };
    });

    await mockUpstream.listen({ port: 0, host: '127.0.0.1' });
    const addr = mockUpstream.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Unexpected upstream address');
    }
    upstreamUrl = `http://127.0.0.1:${addr.port}`;

    vi.spyOn(pool, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM upstreams')) {
        return {
          rows: [
            {
              id: '11111111-1111-1111-1111-111111111111',
              name: 'Orders Service',
              path_prefix: '/api/orders',
              target_url: upstreamUrl,
              timeout_ms: 2000,
              cb_failure_threshold: 2,
              cb_recovery_timeout_ms: 15000,
              cb_half_open_max_requests: 1,
              is_active: true,
              created_at: new Date(),
            },
          ],
        };
      }
      if (sql.includes('FROM api_keys') && params?.[0] === validKeyHash) {
        return {
          rows: [
            {
              api_key_id: '22222222-2222-2222-2222-222222222222',
              key_hash: validKeyHash,
              status: 'active',
              expires_at: null,
              tenant_id: '33333333-3333-3333-3333-333333333333',
              tenant_name: 'Acme Corp',
              tenant_slug: 'acme-corp',
              rate_limit_rpm: 3,
              rate_limit_window_ms: 60000,
              tenant_active: true,
            },
          ],
        };
      }
      if (sql.includes('UPDATE api_keys') && sql.includes("status = 'revoked'")) {
        return {
          rows: [
            {
              id: params?.[0],
              tenant_id: '33333333-3333-3333-3333-333333333333',
              name: 'default',
              key_prefix: 'gw_live_aaaaaaaa',
              key_hash: validKeyHash,
              status: 'revoked',
              expires_at: null,
              last_used_at: null,
              created_at: new Date(),
            },
          ],
        };
      }
      if (sql.includes('DELETE FROM tenants')) {
        return {
          rows: [
            {
              id: params?.[0],
              name: 'Acme Corp',
              slug: 'acme-corp',
              plan: 'pro',
              rate_limit_rpm: 60,
              rate_limit_window_ms: 60000,
              is_active: true,
              created_at: new Date(),
            },
          ],
        };
      }
      return { rows: [] };
    }) as never);

    vi.spyOn(redis, 'get').mockResolvedValue(null);
    vi.spyOn(redis, 'set').mockResolvedValue('OK');
    vi.spyOn(redis, 'del').mockResolvedValue(1);
    vi.spyOn(redis, 'eval').mockImplementation((async (
      _script: unknown,
      _numKeys: unknown,
      _key: unknown,
      _now: unknown,
      _win: unknown,
      limitStr: unknown
    ) => {
      const limit = Number(limitStr);
      if (windowCount >= limit) {
        return [0, windowCount, 30000];
      }
      windowCount += 1;
      return [1, windowCount, 60000];
    }) as never);
    vi.spyOn(redis, 'xadd').mockImplementation((async (...args: unknown[]) => {
      xaddCalls.push(String(args[args.length - 1]));
      return '1-0';
    }) as never);
    vi.spyOn(redis, 'publish').mockResolvedValue(1);

    gatewayCtx = await buildApp({ logger: false });
    invalidateUpstreamCache();
  });

  beforeEach(() => {
    windowCount = 0;
    upstreamMode = 'ok';
    xaddCalls.length = 0;
    gatewayCtx.circuitRegistry.reset('11111111-1111-1111-1111-111111111111');
  });

  afterAll(async () => {
    await gatewayCtx.app.close();
    await mockUpstream.close();
    vi.restoreAllMocks();
  });

  it('returns 401 when X-API-Key is missing or invalid', async () => {
    const missingRes = await gatewayCtx.app.inject({
      method: 'GET',
      url: '/api/orders',
    });
    expect(missingRes.statusCode).toBe(401);

    const badRes = await gatewayCtx.app.inject({
      method: 'GET',
      url: '/api/orders',
      headers: { 'x-api-key': 'gw_live_invalid' },
    });
    expect(badRes.statusCode).toBe(401);
  });

  it('proxies valid requests, sets rate-limit headers, and enforces 429 on quota exceed', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await gatewayCtx.app.inject({
        method: 'GET',
        url: '/api/orders',
        headers: { 'x-api-key': validRawKey },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, items: ['order-1'] });
      expect(res.headers['x-ratelimit-limit']).toBe('3');
      expect(res.headers['x-circuit-state']).toBe('CLOSED');
    }

    const limitedRes = await gatewayCtx.app.inject({
      method: 'GET',
      url: '/api/orders',
      headers: { 'x-api-key': validRawKey },
    });
    expect(limitedRes.statusCode).toBe(429);
    expect(limitedRes.headers['retry-after']).toBeDefined();
    expect(xaddCalls.length).toBeGreaterThanOrEqual(4);
  });

  it('trips circuit breaker to OPEN on repeated upstream 500s and fast-fails with 503', async () => {
    upstreamMode = 'fail500';

    const r1 = await gatewayCtx.app.inject({
      method: 'GET',
      url: '/api/orders',
      headers: { 'x-api-key': validRawKey },
    });
    expect(r1.statusCode).toBe(500);

    const r2 = await gatewayCtx.app.inject({
      method: 'GET',
      url: '/api/orders',
      headers: { 'x-api-key': validRawKey },
    });
    expect(r2.statusCode).toBe(500);
    expect(r2.headers['x-circuit-state']).toBe('OPEN');

    // 3rd call hits OPEN circuit directly without upstream call
    const r3 = await gatewayCtx.app.inject({
      method: 'GET',
      url: '/api/orders',
      headers: { 'x-api-key': validRawKey },
    });
    expect(r3.statusCode).toBe(503);
    expect(r3.headers['x-circuit-state']).toBe('OPEN');
  });

  it('supports revoking an API key and deleting a tenant via DELETE without body', async () => {
    const revokeRes = await gatewayCtx.app.inject({
      method: 'DELETE',
      url: '/admin/api-keys/22222222-2222-2222-2222-222222222222',
      headers: { 'x-admin-secret': 'dev-admin-secret' },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json().key.status).toBe('revoked');

    const deleteTenantRes = await gatewayCtx.app.inject({
      method: 'DELETE',
      url: '/admin/tenants/33333333-3333-3333-3333-333333333333',
      headers: { 'x-admin-secret': 'dev-admin-secret' },
    });
    expect(deleteTenantRes.statusCode).toBe(200);
    expect(deleteTenantRes.json().tenant.id).toBe(
      '33333333-3333-3333-3333-333333333333'
    );
  });
});
