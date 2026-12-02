import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '../config/env.js';
import { createApiKey } from '../auth/apiKeyService.js';
import { redis } from '../redis/client.js';
import { runMigrations } from './migrate.js';
import { pool } from './pool.js';

const __filename = fileURLToPath(import.meta.url);

export async function seedDatabase(): Promise<void> {
  await runMigrations();

  const tenants = [
    {
      name: 'Acme Corp',
      slug: 'acme-corp',
      plan: 'pro',
      rate_limit_rpm: 60,
      rate_limit_window_ms: 60000,
    },
    {
      name: 'Beta Labs',
      slug: 'beta-labs',
      plan: 'starter',
      rate_limit_rpm: 20,
      rate_limit_window_ms: 60000,
    },
  ];

  for (const t of tenants) {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO tenants (name, slug, plan, rate_limit_rpm, rate_limit_window_ms)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [t.name, t.slug, t.plan, t.rate_limit_rpm, t.rate_limit_window_ms]
    );
    const tenantId = res.rows[0].id;

    const existingKeys = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM api_keys WHERE tenant_id = $1 AND status != 'revoked'`,
      [tenantId]
    );

    if (Number(existingKeys.rows[0].count) === 0) {
      const created = await createApiKey(tenantId, `${t.slug}-default`);
      console.log(
        `[SEED] Tenant "${t.name}" (${t.rate_limit_rpm} RPM) -> API Key: ${created.raw_key}`
      );
    } else {
      console.log(`[SEED] Tenant "${t.name}" already has active API key(s).`);
    }
  }

  const upstreams = [
    {
      name: 'Orders Service',
      path_prefix: '/api/orders',
      target_url: env.MOCK_UPSTREAM_URL,
      timeout_ms: 4000,
      cb_failure_threshold: 5,
      cb_recovery_timeout_ms: 15000,
      cb_half_open_max_requests: 2,
    },
    {
      name: 'Users Service',
      path_prefix: '/api/users',
      target_url: env.MOCK_UPSTREAM_URL,
      timeout_ms: 4000,
      cb_failure_threshold: 5,
      cb_recovery_timeout_ms: 15000,
      cb_half_open_max_requests: 2,
    },
  ];

  for (const u of upstreams) {
    await pool.query(
      `INSERT INTO upstreams (
         name, path_prefix, target_url, timeout_ms,
         cb_failure_threshold, cb_recovery_timeout_ms, cb_half_open_max_requests
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (path_prefix) DO UPDATE SET
         target_url = EXCLUDED.target_url`,
      [
        u.name,
        u.path_prefix,
        u.target_url,
        u.timeout_ms,
        u.cb_failure_threshold,
        u.cb_recovery_timeout_ms,
        u.cb_half_open_max_requests,
      ]
    );
  }
  console.log(`[SEED] Upstreams configured -> ${env.MOCK_UPSTREAM_URL}`);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  seedDatabase()
    .then(async () => {
      await redis.quit();
      await pool.end();
    })
    .catch(async (err) => {
      console.error('Seed failed:', err);
      await redis.quit().catch(() => {});
      await pool.end().catch(() => {});
      process.exit(1);
    });
}
