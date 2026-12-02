import type { FastifyInstance } from 'fastify';
import type {
  AnalyticsSummary,
  TimeseriesPoint,
} from '@gateway/shared';
import { pool } from '../db/pool.js';
import { LIVE_EVENTS_CHANNEL } from '../pipeline/logProducer.js';
import { createSubscriber } from '../redis/client.js';
import { verifyAdminSecret } from './adminRoutes.js';

const WINDOW_MAP: Record<string, { interval: string; seconds: number }> = {
  '5m': { interval: '5 minutes', seconds: 300 },
  '15m': { interval: '15 minutes', seconds: 900 },
  '1h': { interval: '1 hour', seconds: 3600 },
  '24h': { interval: '24 hours', seconds: 86400 },
};

const BUCKET_SECONDS: Record<string, number> = {
  '10s': 10,
  '30s': 30,
  '1m': 60,
  '5m': 300,
  '1h': 3600,
};

export async function registerAnalyticsRoutes(
  fastify: FastifyInstance
): Promise<void> {
  fastify.register(
    async function analyticsScope(instance) {
      instance.addHook('preHandler', verifyAdminSecret);

      instance.get<{ Querystring: { window?: string } }>(
        '/analytics/summary',
        async (request): Promise<AnalyticsSummary> => {
          const winKey = request.query.window ?? '1h';
          const win = WINDOW_MAP[winKey] ?? WINDOW_MAP['1h'];

          const aggRes = await pool.query<{
            total_requests: string;
            error_count: string;
            rate_limited_count: string;
            avg_latency_ms: string | null;
            p50_latency_ms: string | null;
            p95_latency_ms: string | null;
            p99_latency_ms: string | null;
          }>(
            `SELECT
               COUNT(*)::text AS total_requests,
               COUNT(*) FILTER (WHERE status_code >= 500)::text AS error_count,
               COUNT(*) FILTER (WHERE rate_limited = TRUE)::text AS rate_limited_count,
               COALESCE(AVG(latency_ms), 0)::text AS avg_latency_ms,
               COALESCE(PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY latency_ms), 0)::text AS p50_latency_ms,
               COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY latency_ms), 0)::text AS p95_latency_ms,
               COALESCE(PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY latency_ms), 0)::text AS p99_latency_ms
             FROM request_logs
             WHERE created_at >= NOW() - ($1::interval)`,
            [win.interval]
          );

          const row = aggRes.rows[0];
          const total = Number(row.total_requests);
          const errorCount = Number(row.error_count);
          const rlCount = Number(row.rate_limited_count);

          const tenantRes = await pool.query<{
            tenant_id: string | null;
            tenant_name: string;
            total_requests: string;
            rate_limited_count: string;
            error_count: string;
            avg_latency_ms: string;
            p95_latency_ms: string;
          }>(
            `SELECT
               l.tenant_id,
               COALESCE(t.name, 'Unauthenticated') AS tenant_name,
               COUNT(*)::text AS total_requests,
               COUNT(*) FILTER (WHERE l.rate_limited = TRUE)::text AS rate_limited_count,
               COUNT(*) FILTER (WHERE l.status_code >= 500)::text AS error_count,
               COALESCE(AVG(l.latency_ms), 0)::text AS avg_latency_ms,
               COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY l.latency_ms), 0)::text AS p95_latency_ms
             FROM request_logs l
             LEFT JOIN tenants t ON t.id = l.tenant_id
             WHERE l.created_at >= NOW() - ($1::interval)
             GROUP BY l.tenant_id, t.name
             ORDER BY COUNT(*) DESC
             LIMIT 10`,
            [win.interval]
          );

          return {
            window: winKey,
            total_requests: total,
            rps: Math.round((total / win.seconds) * 100) / 100,
            error_rate:
              total > 0 ? Math.round((errorCount / total) * 10000) / 100 : 0,
            rate_limited_count: rlCount,
            rate_limited_rate:
              total > 0 ? Math.round((rlCount / total) * 10000) / 100 : 0,
            avg_latency_ms: Math.round(Number(row.avg_latency_ms) * 100) / 100,
            p50_latency_ms: Math.round(Number(row.p50_latency_ms) * 100) / 100,
            p95_latency_ms: Math.round(Number(row.p95_latency_ms) * 100) / 100,
            p99_latency_ms: Math.round(Number(row.p99_latency_ms) * 100) / 100,
            top_tenants: tenantRes.rows.map((r) => ({
              tenant_id: r.tenant_id,
              tenant_name: r.tenant_name,
              total_requests: Number(r.total_requests),
              rate_limited_count: Number(r.rate_limited_count),
              error_count: Number(r.error_count),
              avg_latency_ms: Math.round(Number(r.avg_latency_ms) * 100) / 100,
              p95_latency_ms: Math.round(Number(r.p95_latency_ms) * 100) / 100,
            })),
          };
        }
      );

      instance.get<{ Querystring: { window?: string; bucket?: string } }>(
        '/analytics/timeseries',
        async (request): Promise<{ series: TimeseriesPoint[] }> => {
          const winKey = request.query.window ?? '1h';
          const win = WINDOW_MAP[winKey] ?? WINDOW_MAP['1h'];
          const defaultBucket = winKey === '5m' ? '10s' : winKey === '24h' ? '1h' : '1m';
          const bucketSec =
            BUCKET_SECONDS[request.query.bucket ?? defaultBucket] ?? 60;

          const res = await pool.query<{
            bucket: Date;
            total: string;
            status_2xx: string;
            status_4xx: string;
            status_429: string;
            status_5xx: string;
            p50_latency_ms: string;
            p95_latency_ms: string;
            p99_latency_ms: string;
          }>(
            `SELECT
               to_timestamp(floor(extract(epoch from created_at) / $2) * $2) AS bucket,
               COUNT(*)::text AS total,
               COUNT(*) FILTER (WHERE status_code >= 200 AND status_code < 300)::text AS status_2xx,
               COUNT(*) FILTER (WHERE status_code >= 400 AND status_code < 500 AND status_code != 429)::text AS status_4xx,
               COUNT(*) FILTER (WHERE status_code = 429)::text AS status_429,
               COUNT(*) FILTER (WHERE status_code >= 500)::text AS status_5xx,
               COALESCE(PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY latency_ms), 0)::text AS p50_latency_ms,
               COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY latency_ms), 0)::text AS p95_latency_ms,
               COALESCE(PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY latency_ms), 0)::text AS p99_latency_ms
             FROM request_logs
             WHERE created_at >= NOW() - ($1::interval)
             GROUP BY 1
             ORDER BY 1 ASC`,
            [win.interval, bucketSec]
          );

          return {
            series: res.rows.map((r) => ({
              bucket: new Date(r.bucket).toISOString(),
              total: Number(r.total),
              status_2xx: Number(r.status_2xx),
              status_4xx: Number(r.status_4xx),
              status_429: Number(r.status_429),
              status_5xx: Number(r.status_5xx),
              p50_latency_ms: Math.round(Number(r.p50_latency_ms) * 100) / 100,
              p95_latency_ms: Math.round(Number(r.p95_latency_ms) * 100) / 100,
              p99_latency_ms: Math.round(Number(r.p99_latency_ms) * 100) / 100,
            })),
          };
        }
      );

      instance.get<{
        Querystring: { limit?: string; tenantId?: string; status?: string };
      }>('/analytics/logs', async (request) => {
        const limit = Math.min(200, Math.max(1, Number(request.query.limit ?? 50)));
        const conditions: string[] = [];
        const params: unknown[] = [];

        if (request.query.tenantId) {
          params.push(request.query.tenantId);
          conditions.push(`l.tenant_id = $${params.length}`);
        }
        if (request.query.status) {
          const statusFilter = request.query.status;
          if (statusFilter === '429') {
            conditions.push(`l.status_code = 429`);
          } else if (statusFilter === '5xx') {
            conditions.push(`l.status_code >= 500`);
          } else if (statusFilter === '4xx') {
            conditions.push(`l.status_code >= 400 AND l.status_code < 500`);
          } else if (statusFilter === '2xx') {
            conditions.push(`l.status_code >= 200 AND l.status_code < 300`);
          }
        }

        params.push(limit);
        const whereClause =
          conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

        const res = await pool.query(
          `SELECT
             l.id, l.request_id, l.tenant_id, t.name AS tenant_name,
             l.api_key_id, l.upstream_id, u.name AS upstream_name,
             l.method, l.path, l.status_code, l.latency_ms,
             l.rate_limited, l.circuit_state, l.error_message, l.created_at
           FROM request_logs l
           LEFT JOIN tenants t ON t.id = l.tenant_id
           LEFT JOIN upstreams u ON u.id = l.upstream_id
           ${whereClause}
           ORDER BY l.created_at DESC
           LIMIT $${params.length}`,
          params
        );

        return { logs: res.rows };
      });

      instance.get('/stream', async (request, reply) => {
        reply.hijack();
        const origin = request.headers.origin || '*';
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': origin,
          'X-Accel-Buffering': 'no',
        });

        reply.raw.write('retry: 3000\n\n');
        reply.raw.write(
          `data: ${JSON.stringify({
            type: 'heartbeat',
            data: { timestamp: new Date().toISOString() },
          })}\n\n`
        );

        const sub = createSubscriber();
        await sub.connect();
        await sub.subscribe(LIVE_EVENTS_CHANNEL);

        const onMessage = (_channel: string, message: string) => {
          if (!reply.raw.writableEnded) {
            reply.raw.write(`data: ${message}\n\n`);
          }
        };

        sub.on('message', onMessage);

        const heartbeatTimer = setInterval(() => {
          if (!reply.raw.writableEnded) {
            reply.raw.write(
              `data: ${JSON.stringify({
                type: 'heartbeat',
                data: { timestamp: new Date().toISOString() },
              })}\n\n`
            );
          }
        }, 15000);

        const cleanup = () => {
          clearInterval(heartbeatTimer);
          sub.off('message', onMessage);
          sub.unsubscribe(LIVE_EVENTS_CHANNEL).catch(() => {});
          sub.quit().catch(() => {});
        };

        request.raw.on('close', cleanup);
        return reply;
      });
    },
    { prefix: '/admin' }
  );
}
