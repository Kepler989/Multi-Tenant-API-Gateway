import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  constantTimeHashEqual,
  generateRawApiKey,
  hashApiKey,
  isKeyValidNow,
  rotateApiKey,
  verifyApiKey,
} from '../src/auth/apiKeyService.js';
import { pool } from '../src/db/pool.js';
import { redis } from '../src/redis/client.js';

describe('apiKeyService', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('generates gw_live_ prefixed keys with deterministic HMAC-SHA256 hashes', () => {
    const { rawKey, prefix } = generateRawApiKey();
    expect(rawKey.startsWith('gw_live_')).toBe(true);
    expect(rawKey.length).toBe('gw_live_'.length + 48);
    expect(prefix).toBe(rawKey.slice(0, 16));

    const h1 = hashApiKey(rawKey, 'pepper-a');
    const h2 = hashApiKey(rawKey, 'pepper-a');
    const h3 = hashApiKey(rawKey, 'pepper-b');
    expect(h1).toHaveLength(64);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(constantTimeHashEqual(h1, h2)).toBe(true);
    expect(constantTimeHashEqual(h1, h3)).toBe(false);
  });

  it('validates key status, grace window expiry, and tenant active flag', () => {
    const now = 1_700_000_000_000;
    const future = new Date(now + 60_000).toISOString();
    const past = new Date(now - 1_000).toISOString();

    expect(isKeyValidNow('active', null, true, now)).toBe(true);
    expect(isKeyValidNow('rotating', future, true, now)).toBe(true);
    expect(isKeyValidNow('rotating', past, true, now)).toBe(false);
    expect(isKeyValidNow('revoked', null, true, now)).toBe(false);
    expect(isKeyValidNow('active', null, false, now)).toBe(false);
  });

  it('verifies a key from Postgres and caches it in Redis', async () => {
    const { rawKey } = generateRawApiKey();
    const hash = hashApiKey(rawKey);

    vi.spyOn(redis, 'get').mockResolvedValue(null);
    const setSpy = vi.spyOn(redis, 'set').mockResolvedValue('OK');
    vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
      if (sql.includes('FROM api_keys')) {
        return {
          rows: [
            {
              api_key_id: 'key-1',
              key_hash: hash,
              status: 'active',
              expires_at: null,
              tenant_id: 'ten-1',
              tenant_name: 'Acme',
              tenant_slug: 'acme',
              rate_limit_rpm: 60,
              rate_limit_window_ms: 60000,
              tenant_active: true,
            },
          ],
        };
      }
      return { rows: [] };
    }) as never);

    const ctx = await verifyApiKey(rawKey);
    expect(ctx).not.toBeNull();
    expect(ctx?.tenantId).toBe('ten-1');
    expect(ctx?.rateLimitRpm).toBe(60);
    expect(setSpy).toHaveBeenCalledTimes(1);
  });

  it('rotates an active key transactionally and invalidates old cache', async () => {
    const delSpy = vi.spyOn(redis, 'del').mockResolvedValue(1);
    const release = vi.fn();
    const clientQuery = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'old-key-id',
            tenant_id: 'ten-1',
            name: 'prod',
            key_hash: 'oldhash123',
            status: 'active',
          },
        ],
      }) // SELECT FOR UPDATE
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'new-key-id',
            tenant_id: 'ten-1',
            name: 'prod',
            key_prefix: 'gw_live_newprefi',
            status: 'active',
            expires_at: null,
            last_used_at: null,
            created_at: new Date(),
          },
        ],
      }) // INSERT new key
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'old-key-id',
            tenant_id: 'ten-1',
            name: 'prod',
            key_prefix: 'gw_live_oldprefi',
            status: 'rotating',
            expires_at: new Date(Date.now() + 900_000),
            last_used_at: null,
            created_at: new Date(),
          },
        ],
      }) // UPDATE old key
      .mockResolvedValueOnce({ rows: [] }); // COMMIT

    vi.spyOn(pool, 'connect').mockResolvedValue({
      query: clientQuery,
      release,
    } as never);

    const rotated = await rotateApiKey('old-key-id', 900);
    expect(rotated).not.toBeNull();
    expect(rotated?.raw_key.startsWith('gw_live_')).toBe(true);
    expect(rotated?.previous_key.status).toBe('rotating');
    expect(delSpy).toHaveBeenCalledWith('auth:key:oldhash123');
    expect(release).toHaveBeenCalledTimes(1);
  });
});
