import crypto from 'node:crypto';
import type {
  ApiKeyRecord,
  ApiKeyStatus,
  CreateApiKeyResponse,
  RotateApiKeyResponse,
} from '@gateway/shared';
import { env } from '../config/env.js';
import { pool } from '../db/pool.js';
import { redis } from '../redis/client.js';

export interface VerifiedTenantContext {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  rateLimitRpm: number;
  rateLimitWindowMs: number;
  apiKeyId: string;
  keyStatus: ApiKeyStatus;
  expiresAt: string | null;
}

const KEY_CACHE_TTL_SEC = 60;
const keyCacheKey = (hash: string) => `auth:key:${hash}`;

export function generateRawApiKey(): { rawKey: string; prefix: string } {
  const randomPart = crypto.randomBytes(24).toString('hex');
  const rawKey = `gw_live_${randomPart}`;
  return {
    rawKey,
    prefix: rawKey.slice(0, 16),
  };
}

export function hashApiKey(rawKey: string, pepper = env.API_KEY_PEPPER): string {
  return crypto.createHmac('sha256', pepper).update(rawKey).digest('hex');
}

export function constantTimeHashEqual(hashA: string, hashB: string): boolean {
  const bufA = Buffer.from(hashA, 'hex');
  const bufB = Buffer.from(hashB, 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isKeyValidNow(
  status: ApiKeyStatus,
  expiresAt: string | Date | null,
  tenantActive: boolean,
  nowMs = Date.now()
): boolean {
  if (!tenantActive) return false;
  if (status === 'revoked') return false;
  if (expiresAt) {
    const expMs = new Date(expiresAt).getTime();
    if (Number.isNaN(expMs) || expMs <= nowMs) {
      return false;
    }
  }
  return true;
}

export async function verifyApiKey(
  rawKey: string
): Promise<VerifiedTenantContext | null> {
  if (!rawKey || !rawKey.startsWith('gw_live_')) {
    return null;
  }

  const hash = hashApiKey(rawKey);
  const cacheKey = keyCacheKey(hash);

  try {
    const cached = await redis.get(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached) as VerifiedTenantContext;
      if (isKeyValidNow(parsed.keyStatus, parsed.expiresAt, true)) {
        touchLastUsed(parsed.apiKeyId);
        return parsed;
      }
      await redis.del(cacheKey);
      return null;
    }
  } catch {
    // Fall through to DB lookup if Redis cache is unavailable
  }

  const result = await pool.query<{
    api_key_id: string;
    key_hash: string;
    status: ApiKeyStatus;
    expires_at: Date | null;
    tenant_id: string;
    tenant_name: string;
    tenant_slug: string;
    rate_limit_rpm: number;
    rate_limit_window_ms: number;
    tenant_active: boolean;
  }>(
    `SELECT
       k.id AS api_key_id,
       k.key_hash,
       k.status,
       k.expires_at,
       t.id AS tenant_id,
       t.name AS tenant_name,
       t.slug AS tenant_slug,
       t.rate_limit_rpm,
       t.rate_limit_window_ms,
       t.is_active AS tenant_active
     FROM api_keys k
     JOIN tenants t ON t.id = k.tenant_id
     WHERE k.key_hash = $1
     LIMIT 1`,
    [hash]
  );

  const row = result.rows[0];
  if (!row) return null;
  if (!constantTimeHashEqual(hash, row.key_hash)) return null;

  const expiresAtIso = row.expires_at ? row.expires_at.toISOString() : null;
  if (!isKeyValidNow(row.status, expiresAtIso, row.tenant_active)) {
    return null;
  }

  const ctx: VerifiedTenantContext = {
    tenantId: row.tenant_id,
    tenantName: row.tenant_name,
    tenantSlug: row.tenant_slug,
    rateLimitRpm: row.rate_limit_rpm,
    rateLimitWindowMs: row.rate_limit_window_ms,
    apiKeyId: row.api_key_id,
    keyStatus: row.status,
    expiresAt: expiresAtIso,
  };

  try {
    let ttl = KEY_CACHE_TTL_SEC;
    if (expiresAtIso) {
      const remainingSec = Math.floor(
        (new Date(expiresAtIso).getTime() - Date.now()) / 1000
      );
      if (remainingSec > 0) {
        ttl = Math.min(KEY_CACHE_TTL_SEC, remainingSec);
      }
    }
    await redis.set(cacheKey, JSON.stringify(ctx), 'EX', Math.max(1, ttl));
  } catch {
    // Non-fatal cache write failure
  }

  touchLastUsed(row.api_key_id);
  return ctx;
}

function touchLastUsed(apiKeyId: string): void {
  pool
    .query('UPDATE api_keys SET last_used_at = NOW() WHERE id = $1', [apiKeyId])
    .catch(() => {});
}

export async function invalidateTenantKeyCache(tenantId: string): Promise<void> {
  const res = await pool.query<{ key_hash: string }>(
    'SELECT key_hash FROM api_keys WHERE tenant_id = $1',
    [tenantId]
  );
  if (res.rows.length === 0) return;
  const keys = res.rows.map((r) => keyCacheKey(r.key_hash));
  await redis.del(...keys).catch(() => {});
}

export async function createApiKey(
  tenantId: string,
  name: string
): Promise<CreateApiKeyResponse> {
  const { rawKey, prefix } = generateRawApiKey();
  const hash = hashApiKey(rawKey);

  const res = await pool.query<ApiKeyRecord>(
    `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, status)
     VALUES ($1, $2, $3, $4, 'active')
     RETURNING id, tenant_id, name, key_prefix, status, expires_at, last_used_at, created_at`,
    [tenantId, name, prefix, hash]
  );

  return {
    key: serializeApiKeyRow(res.rows[0]),
    raw_key: rawKey,
  };
}

export async function rotateApiKey(
  keyId: string,
  gracePeriodSec = 900
): Promise<RotateApiKeyResponse | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existingRes = await client.query<{
      id: string;
      tenant_id: string;
      name: string;
      key_hash: string;
      status: ApiKeyStatus;
    }>(
      `SELECT id, tenant_id, name, key_hash, status
       FROM api_keys
       WHERE id = $1
       FOR UPDATE`,
      [keyId]
    );

    const oldRow = existingRes.rows[0];
    if (!oldRow || oldRow.status === 'revoked') {
      await client.query('ROLLBACK');
      return null;
    }

    const { rawKey, prefix } = generateRawApiKey();
    const newHash = hashApiKey(rawKey);

    const newKeyRes = await client.query<ApiKeyRecord>(
      `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, status)
       VALUES ($1, $2, $3, $4, 'active')
       RETURNING id, tenant_id, name, key_prefix, status, expires_at, last_used_at, created_at`,
      [oldRow.tenant_id, oldRow.name, prefix, newHash]
    );

    const updatedOldRes = await client.query<ApiKeyRecord>(
      `UPDATE api_keys
       SET status = 'rotating',
           expires_at = NOW() + ($2 * INTERVAL '1 second')
       WHERE id = $1
       RETURNING id, tenant_id, name, key_prefix, status, expires_at, last_used_at, created_at`,
      [oldRow.id, gracePeriodSec]
    );

    await client.query('COMMIT');
    await redis.del(keyCacheKey(oldRow.key_hash)).catch(() => {});

    return {
      new_key: serializeApiKeyRow(newKeyRes.rows[0]),
      raw_key: rawKey,
      previous_key: serializeApiKeyRow(updatedOldRes.rows[0]),
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function revokeApiKey(keyId: string): Promise<ApiKeyRecord | null> {
  const res = await pool.query<ApiKeyRecord & { key_hash: string }>(
    `UPDATE api_keys
     SET status = 'revoked'
     WHERE id = $1
     RETURNING id, tenant_id, name, key_prefix, key_hash, status, expires_at, last_used_at, created_at`,
    [keyId]
  );

  const row = res.rows[0];
  if (!row) return null;

  await redis.del(keyCacheKey(row.key_hash)).catch(() => {});
  return serializeApiKeyRow(row);
}

function serializeApiKeyRow(
  row: ApiKeyRecord & { key_hash?: string }
): ApiKeyRecord {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    tenant_name: row.tenant_name,
    name: row.name,
    key_prefix: row.key_prefix,
    status: row.status,
    expires_at: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    last_used_at: row.last_used_at
      ? new Date(row.last_used_at).toISOString()
      : null,
    created_at: new Date(row.created_at).toISOString(),
  };
}
