CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(120) NOT NULL,
  slug VARCHAR(80) NOT NULL UNIQUE,
  plan VARCHAR(40) NOT NULL DEFAULT 'standard',
  rate_limit_rpm INTEGER NOT NULL DEFAULT 60 CHECK (rate_limit_rpm > 0),
  rate_limit_window_ms INTEGER NOT NULL DEFAULT 60000 CHECK (rate_limit_window_ms >= 1000),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name VARCHAR(120) NOT NULL,
  key_prefix VARCHAR(16) NOT NULL,
  key_hash VARCHAR(64) NOT NULL UNIQUE,
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'rotating', 'revoked')),
  expires_at TIMESTAMPTZ NULL,
  last_used_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_api_keys_tenant ON api_keys(tenant_id);

CREATE TABLE IF NOT EXISTS upstreams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(120) NOT NULL,
  path_prefix VARCHAR(120) NOT NULL UNIQUE,
  target_url VARCHAR(255) NOT NULL,
  timeout_ms INTEGER NOT NULL DEFAULT 5000 CHECK (timeout_ms > 0),
  cb_failure_threshold INTEGER NOT NULL DEFAULT 5 CHECK (cb_failure_threshold > 0),
  cb_recovery_timeout_ms INTEGER NOT NULL DEFAULT 15000 CHECK (cb_recovery_timeout_ms >= 1000),
  cb_half_open_max_requests INTEGER NOT NULL DEFAULT 2 CHECK (cb_half_open_max_requests > 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS request_logs (
  id BIGSERIAL PRIMARY KEY,
  request_id VARCHAR(64) NOT NULL,
  tenant_id UUID NULL REFERENCES tenants(id) ON DELETE SET NULL,
  api_key_id UUID NULL REFERENCES api_keys(id) ON DELETE SET NULL,
  upstream_id UUID NULL REFERENCES upstreams(id) ON DELETE SET NULL,
  method VARCHAR(12) NOT NULL,
  path TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  latency_ms DOUBLE PRECISION NOT NULL,
  rate_limited BOOLEAN NOT NULL DEFAULT FALSE,
  circuit_state VARCHAR(16) NOT NULL DEFAULT 'NONE',
  error_message TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_request_logs_created_at ON request_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_request_logs_tenant_created ON request_logs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_request_logs_status_created ON request_logs(status_code, created_at DESC);
