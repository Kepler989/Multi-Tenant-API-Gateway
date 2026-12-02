import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  createApiKey,
  invalidateTenantKeyCache,
  revokeApiKey,
  rotateApiKey,
} from '../auth/apiKeyService.js';
import type { CircuitBreakerRegistry } from '../circuitbreaker/circuitBreaker.js';
import { env } from '../config/env.js';
import { pool } from '../db/pool.js';
import {
  getActiveUpstreams,
  invalidateUpstreamCache,
} from '../proxy/proxyHandler.js';

export async function verifyAdminSecret(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const headerVal = request.headers['x-admin-secret'];
  const headerSecret = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  const querySecret = (request.query as Record<string, string | undefined>)
    ?.adminSecret;
  const provided = headerSecret || querySecret || '';

  const expectedBuf = Buffer.from(env.ADMIN_SECRET, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');

  if (
    expectedBuf.length === 0 ||
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return reply.code(401).send({
      error: 'unauthorized',
      message: 'Invalid or missing X-Admin-Secret',
    });
  }
}

const createTenantSchema = z.object({
  name: z.string().min(1).max(120),
  slug: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9-]+$/),
  plan: z.string().min(1).max(40).default('standard'),
  rate_limit_rpm: z.coerce.number().int().positive().default(60),
  rate_limit_window_ms: z.coerce.number().int().min(1000).default(60000),
});

const updateTenantSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  plan: z.string().min(1).max(40).optional(),
  rate_limit_rpm: z.coerce.number().int().positive().optional(),
  rate_limit_window_ms: z.coerce.number().int().min(1000).optional(),
  is_active: z.boolean().optional(),
});

const createKeySchema = z.object({
  tenant_id: z.string().uuid(),
  name: z.string().min(1).max(120),
});

const rotateKeySchema = z
  .object({
    grace_period_seconds: z.coerce
      .number()
      .int()
      .min(0)
      .max(86400)
      .default(900),
  })
  .default({ grace_period_seconds: 900 });

const createUpstreamSchema = z.object({
  name: z.string().min(1).max(120),
  path_prefix: z.string().startsWith('/').max(120),
  target_url: z.string().url().max(255),
  timeout_ms: z.coerce.number().int().positive().default(4000),
  cb_failure_threshold: z.coerce.number().int().positive().default(5),
  cb_recovery_timeout_ms: z.coerce.number().int().min(1000).default(15000),
  cb_half_open_max_requests: z.coerce.number().int().positive().default(2),
});

const updateUpstreamSchema = createUpstreamSchema.partial().extend({
  is_active: z.boolean().optional(),
});

export async function registerAdminRoutes(
  fastify: FastifyInstance,
  circuitRegistry: CircuitBreakerRegistry
): Promise<void> {
  fastify.register(
    async function adminScope(instance) {
      instance.addHook('preHandler', verifyAdminSecret);

      // Tenants
      instance.get('/tenants', async () => {
        const res = await pool.query(
          `SELECT id, name, slug, plan, rate_limit_rpm, rate_limit_window_ms, is_active, created_at
           FROM tenants
           ORDER BY created_at DESC`
        );
        return { tenants: res.rows };
      });

      instance.post('/tenants', async (request, reply) => {
        const parsed = createTenantSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: parsed.error.flatten() });
        }
        const d = parsed.data;
        try {
          const res = await pool.query(
            `INSERT INTO tenants (name, slug, plan, rate_limit_rpm, rate_limit_window_ms)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, name, slug, plan, rate_limit_rpm, rate_limit_window_ms, is_active, created_at`,
            [d.name, d.slug, d.plan, d.rate_limit_rpm, d.rate_limit_window_ms]
          );
          return reply.code(201).send({ tenant: res.rows[0] });
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Database error';
          return reply.code(409).send({ error: 'conflict', message: msg });
        }
      });

      instance.patch<{ Params: { id: string } }>(
        '/tenants/:id',
        async (request, reply) => {
          const parsed = updateTenantSchema.safeParse(request.body);
          if (!parsed.success) {
            return reply.code(400).send({ error: parsed.error.flatten() });
          }
          const d = parsed.data;
          const sets: string[] = [];
          const values: unknown[] = [];
          let idx = 1;

          for (const [key, val] of Object.entries(d)) {
            if (val !== undefined) {
              sets.push(`${key} = $${idx++}`);
              values.push(val);
            }
          }
          if (sets.length === 0) {
            return reply.code(400).send({ error: 'No fields to update' });
          }

          values.push(request.params.id);
          const res = await pool.query(
            `UPDATE tenants SET ${sets.join(', ')} WHERE id = $${idx}
             RETURNING id, name, slug, plan, rate_limit_rpm, rate_limit_window_ms, is_active, created_at`,
            values
          );
          if (res.rows.length === 0) {
            return reply.code(404).send({ error: 'Tenant not found' });
          }
          await invalidateTenantKeyCache(request.params.id);
          return { tenant: res.rows[0] };
        }
      );

      instance.delete<{ Params: { id: string } }>(
        '/tenants/:id',
        async (request, reply) => {
          await invalidateTenantKeyCache(request.params.id);
          const res = await pool.query(
            `DELETE FROM tenants WHERE id = $1
             RETURNING id, name, slug, plan, rate_limit_rpm, rate_limit_window_ms, is_active, created_at`,
            [request.params.id]
          );
          if (res.rows.length === 0) {
            return reply.code(404).send({ error: 'Tenant not found' });
          }
          return { tenant: res.rows[0] };
        }
      );

      // API Keys
      instance.get<{ Querystring: { tenantId?: string } }>(
        '/api-keys',
        async (request) => {
          const { tenantId } = request.query;
          const res = await pool.query(
            `SELECT
               k.id, k.tenant_id, t.name AS tenant_name, k.name,
               k.key_prefix, k.status, k.expires_at, k.last_used_at, k.created_at
             FROM api_keys k
             JOIN tenants t ON t.id = k.tenant_id
             ${tenantId ? 'WHERE k.tenant_id = $1' : ''}
             ORDER BY k.created_at DESC`,
            tenantId ? [tenantId] : []
          );
          return { api_keys: res.rows };
        }
      );

      instance.post('/api-keys', async (request, reply) => {
        const parsed = createKeySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: parsed.error.flatten() });
        }
        const created = await createApiKey(
          parsed.data.tenant_id,
          parsed.data.name
        );
        return reply.code(201).send(created);
      });

      instance.post<{ Params: { id: string } }>(
        '/api-keys/:id/rotate',
        async (request, reply) => {
          const parsed = rotateKeySchema.safeParse(request.body ?? {});
          if (!parsed.success) {
            return reply.code(400).send({ error: parsed.error.flatten() });
          }
          const rotated = await rotateApiKey(
            request.params.id,
            parsed.data.grace_period_seconds
          );
          if (!rotated) {
            return reply
              .code(404)
              .send({ error: 'Active API key not found' });
          }
          return reply.code(200).send(rotated);
        }
      );

      instance.delete<{ Params: { id: string } }>(
        '/api-keys/:id',
        async (request, reply) => {
          const revoked = await revokeApiKey(request.params.id);
          if (!revoked) {
            return reply.code(404).send({ error: 'API key not found' });
          }
          return { key: revoked };
        }
      );

      // Upstreams
      instance.get('/upstreams', async () => {
        const res = await pool.query(
          `SELECT id, name, path_prefix, target_url, timeout_ms,
                  cb_failure_threshold, cb_recovery_timeout_ms, cb_half_open_max_requests,
                  is_active, created_at
           FROM upstreams
           ORDER BY path_prefix ASC`
        );
        return { upstreams: res.rows };
      });

      instance.post('/upstreams', async (request, reply) => {
        const parsed = createUpstreamSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: parsed.error.flatten() });
        }
        const d = parsed.data;
        const res = await pool.query(
          `INSERT INTO upstreams (
             name, path_prefix, target_url, timeout_ms,
             cb_failure_threshold, cb_recovery_timeout_ms, cb_half_open_max_requests
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING id, name, path_prefix, target_url, timeout_ms,
                     cb_failure_threshold, cb_recovery_timeout_ms, cb_half_open_max_requests,
                     is_active, created_at`,
          [
            d.name,
            d.path_prefix,
            d.target_url,
            d.timeout_ms,
            d.cb_failure_threshold,
            d.cb_recovery_timeout_ms,
            d.cb_half_open_max_requests,
          ]
        );
        invalidateUpstreamCache();
        return reply.code(201).send({ upstream: res.rows[0] });
      });

      instance.patch<{ Params: { id: string } }>(
        '/upstreams/:id',
        async (request, reply) => {
          const parsed = updateUpstreamSchema.safeParse(request.body);
          if (!parsed.success) {
            return reply.code(400).send({ error: parsed.error.flatten() });
          }
          const d = parsed.data;
          const sets: string[] = [];
          const values: unknown[] = [];
          let idx = 1;
          for (const [k, v] of Object.entries(d)) {
            if (v !== undefined) {
              sets.push(`${k} = $${idx++}`);
              values.push(v);
            }
          }
          if (sets.length === 0) {
            return reply.code(400).send({ error: 'No fields to update' });
          }
          values.push(request.params.id);
          const res = await pool.query(
            `UPDATE upstreams SET ${sets.join(', ')} WHERE id = $${idx}
             RETURNING id, name, path_prefix, target_url, timeout_ms,
                       cb_failure_threshold, cb_recovery_timeout_ms, cb_half_open_max_requests,
                       is_active, created_at`,
            values
          );
          if (res.rows.length === 0) {
            return reply.code(404).send({ error: 'Upstream not found' });
          }
          invalidateUpstreamCache();
          return { upstream: res.rows[0] };
        }
      );

      // Circuit Breakers
      instance.get('/circuits', async () => {
        const upstreams = await getActiveUpstreams();
        return { circuits: circuitRegistry.listStatuses(upstreams) };
      });

      instance.post<{ Params: { upstreamId: string } }>(
        '/circuits/:upstreamId/reset',
        async (request, reply) => {
          const upstreams = await getActiveUpstreams();
          const upstream = upstreams.find(
            (u) => u.id === request.params.upstreamId
          );
          if (!upstream) {
            return reply.code(404).send({ error: 'Upstream not found' });
          }
          const breaker = circuitRegistry.getOrCreate(upstream);
          breaker.reset();
          return { circuit: breaker.getStatus() };
        }
      );
    },
    { prefix: '/admin' }
  );
}
