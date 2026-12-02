import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { request as undiciRequest } from 'undici';
import type { CircuitState, RequestLogEvent, UpstreamConfig } from '@gateway/shared';
import { verifyApiKey } from '../auth/apiKeyService.js';
import type { CircuitBreakerRegistry } from '../circuitbreaker/circuitBreaker.js';
import { pool } from '../db/pool.js';
import { enqueueRequestLog } from '../pipeline/logProducer.js';
import { checkSlidingWindowRateLimit } from '../ratelimit/slidingWindow.js';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

let cachedUpstreams: UpstreamConfig[] | null = null;
let cacheExpiresAt = 0;

export function invalidateUpstreamCache(): void {
  cachedUpstreams = null;
  cacheExpiresAt = 0;
}

export async function getActiveUpstreams(): Promise<UpstreamConfig[]> {
  const now = Date.now();
  if (cachedUpstreams && now < cacheExpiresAt) {
    return cachedUpstreams;
  }

  const res = await pool.query<UpstreamConfig>(
    `SELECT
       id, name, path_prefix, target_url, timeout_ms,
       cb_failure_threshold, cb_recovery_timeout_ms, cb_half_open_max_requests,
       is_active, created_at
     FROM upstreams
     WHERE is_active = TRUE
     ORDER BY LENGTH(path_prefix) DESC`
  );

  cachedUpstreams = res.rows.map((r) => ({
    ...r,
    created_at: new Date(r.created_at).toISOString(),
  }));
  cacheExpiresAt = now + 10_000;
  return cachedUpstreams;
}

export function matchUpstream(
  pathname: string,
  upstreams: UpstreamConfig[]
): UpstreamConfig | null {
  for (const u of upstreams) {
    const prefix = u.path_prefix.endsWith('/')
      ? u.path_prefix.slice(0, -1)
      : u.path_prefix;
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return u;
    }
  }
  return null;
}

export async function registerProxyRoutes(
  fastify: FastifyInstance,
  circuitRegistry: CircuitBreakerRegistry
): Promise<void> {
  fastify.register(async function proxyScope(instance) {
    // Preserve raw request body buffer for arbitrary upstream content types
    instance.addContentTypeParser(
      '*',
      { parseAs: 'buffer' },
      (_req, body, done) => {
        done(null, body);
      }
    );

    instance.route({
      method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      url: '/*',
      handler: async (request: FastifyRequest, reply: FastifyReply) => {
      const startTime = performance.now();
      const requestId =
        (request.headers['x-request-id'] as string | undefined) ||
        crypto.randomUUID();

      const rawUrl = request.url;
      const qIndex = rawUrl.indexOf('?');
      const pathname = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
      const search = qIndex === -1 ? '' : rawUrl.slice(qIndex);

      let tenantId: string | null = null;
      let tenantName: string | null = null;
      let apiKeyId: string | null = null;
      let upstreamId: string | null = null;
      let upstreamName: string | null = null;
      let rateLimited = false;
      let circuitState: CircuitState | 'NONE' = 'NONE';
      let errorMessage: string | null = null;
      let statusCode = 500;

      const emitLog = () => {
        const latencyMs = Math.round((performance.now() - startTime) * 100) / 100;
        reply.header('x-request-id', requestId);
        reply.header('x-gateway-latency-ms', String(latencyMs));

        const event: RequestLogEvent = {
          request_id: requestId,
          tenant_id: tenantId,
          tenant_name: tenantName,
          api_key_id: apiKeyId,
          upstream_id: upstreamId,
          upstream_name: upstreamName,
          method: request.method,
          path: pathname,
          status_code: statusCode,
          latency_ms: latencyMs,
          rate_limited: rateLimited,
          circuit_state: circuitState,
          error_message: errorMessage,
          created_at: new Date().toISOString(),
        };
        void enqueueRequestLog(event);
      };

      // 1. Match upstream route
      const upstreams = await getActiveUpstreams();
      const upstream = matchUpstream(pathname, upstreams);
      if (!upstream) {
        statusCode = 404;
        errorMessage = 'No upstream configured for path';
        emitLog();
        return reply.code(404).send({
          error: 'not_found',
          message: `No upstream route matches "${pathname}"`,
          request_id: requestId,
        });
      }

      upstreamId = upstream.id;
      upstreamName = upstream.name;

      // 2. Authenticate tenant API key
      const rawKeyHeader = request.headers['x-api-key'];
      const rawKey = Array.isArray(rawKeyHeader)
        ? rawKeyHeader[0]
        : rawKeyHeader;

      if (!rawKey) {
        statusCode = 401;
        errorMessage = 'Missing X-API-Key header';
        emitLog();
        return reply.code(401).send({
          error: 'unauthorized',
          message: 'Missing X-API-Key header',
          request_id: requestId,
        });
      }

      const tenantCtx = await verifyApiKey(rawKey);
      if (!tenantCtx) {
        statusCode = 401;
        errorMessage = 'Invalid, expired, or revoked API key';
        emitLog();
        return reply.code(401).send({
          error: 'unauthorized',
          message: 'Invalid, expired, or revoked API key',
          request_id: requestId,
        });
      }

      tenantId = tenantCtx.tenantId;
      tenantName = tenantCtx.tenantName;
      apiKeyId = tenantCtx.apiKeyId;

      // 3. Sliding-window rate limit check
      const rl = await checkSlidingWindowRateLimit(
        tenantCtx.tenantId,
        tenantCtx.rateLimitRpm,
        tenantCtx.rateLimitWindowMs
      );

      reply.header('x-ratelimit-limit', String(rl.limit));
      reply.header('x-ratelimit-remaining', String(rl.remaining));
      reply.header('x-ratelimit-reset', String(Math.ceil(rl.resetMs / 1000)));

      if (!rl.allowed) {
        statusCode = 429;
        rateLimited = true;
        errorMessage = 'Rate limit exceeded';
        const retryAfterSec = Math.max(1, Math.ceil(rl.resetMs / 1000));
        reply.header('retry-after', String(retryAfterSec));
        emitLog();
        return reply.code(429).send({
          error: 'rate_limit_exceeded',
          message: `Tenant "${tenantCtx.tenantName}" exceeded ${rl.limit} requests per window`,
          retry_after_seconds: retryAfterSec,
          request_id: requestId,
        });
      }

      // 4. Circuit breaker gate
      const breaker = circuitRegistry.getOrCreate(upstream);
      const gate = breaker.canExecute();
      circuitState = gate.state;
      reply.header('x-circuit-state', gate.state);

      if (!gate.allowed) {
        statusCode = 503;
        errorMessage = `Circuit breaker ${gate.state} for upstream "${upstream.name}"`;
        emitLog();
        return reply.code(503).send({
          error: 'circuit_open',
          message: `Upstream "${upstream.name}" is temporarily unavailable (circuit ${gate.state})`,
          upstream: upstream.name,
          circuit_state: gate.state,
          request_id: requestId,
        });
      }

      // 5. Proxy request to upstream via undici
      // Strip the '/api' gateway prefix if upstream expects '/orders' or '/users',
      // or forward the remainder cleanly:
      const upstreamPath = pathname.startsWith('/api/')
        ? pathname.slice('/api'.length)
        : pathname;
      const baseTarget = upstream.target_url.endsWith('/')
        ? upstream.target_url.slice(0, -1)
        : upstream.target_url;
      const targetUrl = `${baseTarget}${upstreamPath}${search}`;

      const forwardHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(request.headers)) {
        const lower = k.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'x-api-key') {
          continue;
        }
        if (typeof v === 'string') {
          forwardHeaders[lower] = v;
        } else if (Array.isArray(v)) {
          forwardHeaders[lower] = v.join(', ');
        }
      }
      forwardHeaders['x-request-id'] = requestId;
      forwardHeaders['x-tenant-id'] = tenantCtx.tenantId;
      forwardHeaders['x-tenant-slug'] = tenantCtx.tenantSlug;
      forwardHeaders['x-forwarded-for'] = request.ip;

      const hasBody =
        request.method !== 'GET' &&
        request.method !== 'HEAD' &&
        Buffer.isBuffer(request.body) &&
        request.body.length > 0;

      try {
        const upstreamRes = await undiciRequest(targetUrl, {
          method: request.method as
            | 'GET'
            | 'POST'
            | 'PUT'
            | 'PATCH'
            | 'DELETE'
            | 'OPTIONS',
          headers: forwardHeaders,
          body: hasBody ? (request.body as Buffer) : undefined,
          headersTimeout: upstream.timeout_ms,
          bodyTimeout: upstream.timeout_ms,
        });

        statusCode = upstreamRes.statusCode;

        if (statusCode >= 500) {
          breaker.recordFailure();
          errorMessage = `Upstream returned HTTP ${statusCode}`;
        } else {
          breaker.recordSuccess();
        }

        const updatedState = breaker.getStatus().state;
        circuitState = updatedState;
        reply.header('x-circuit-state', updatedState);

        for (const [hKey, hVal] of Object.entries(upstreamRes.headers)) {
          const lower = hKey.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(lower)) continue;
          if (hVal !== undefined) {
            reply.header(hKey, hVal);
          }
        }

        const bodyBuf = Buffer.from(await upstreamRes.body.arrayBuffer());
        emitLog();
        return reply.code(statusCode).send(bodyBuf);
      } catch (err) {
        breaker.recordFailure();
        const updatedState = breaker.getStatus().state;
        circuitState = updatedState;
        reply.header('x-circuit-state', updatedState);

        const isTimeout =
          err instanceof Error &&
          (err.name === 'HeadersTimeoutError' ||
            err.name === 'BodyTimeoutError' ||
            err.message.toLowerCase().includes('timeout'));

        statusCode = isTimeout ? 504 : 502;
        errorMessage =
          err instanceof Error ? err.message : 'Upstream connection failed';
        emitLog();

        return reply.code(statusCode).send({
          error: isTimeout ? 'gateway_timeout' : 'bad_gateway',
          message: errorMessage,
          upstream: upstream.name,
          circuit_state: updatedState,
          request_id: requestId,
        });
      }
      },
    });
  });
}
