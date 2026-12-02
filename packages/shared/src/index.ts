export type ApiKeyStatus = 'active' | 'rotating' | 'revoked';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface Tenant {
  id: string;
  name: string;
  slug: string;
  plan: string;
  rate_limit_rpm: number;
  rate_limit_window_ms: number;
  is_active: boolean;
  created_at: string;
}

export interface ApiKeyRecord {
  id: string;
  tenant_id: string;
  tenant_name?: string;
  name: string;
  key_prefix: string;
  status: ApiKeyStatus;
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

export interface CreateApiKeyResponse {
  key: ApiKeyRecord;
  raw_key: string;
}

export interface RotateApiKeyResponse {
  new_key: ApiKeyRecord;
  raw_key: string;
  previous_key: ApiKeyRecord;
}

export interface UpstreamConfig {
  id: string;
  name: string;
  path_prefix: string;
  target_url: string;
  timeout_ms: number;
  cb_failure_threshold: number;
  cb_recovery_timeout_ms: number;
  cb_half_open_max_requests: number;
  is_active: boolean;
  created_at: string;
}

export interface CircuitStatus {
  upstream_id: string;
  upstream_name: string;
  path_prefix: string;
  target_url: string;
  state: CircuitState;
  failure_count: number;
  failure_threshold: number;
  half_open_successes: number;
  half_open_max_requests: number;
  last_failure_at: number | null;
  opened_at: number | null;
  next_attempt_at: number | null;
}

export interface RequestLogEvent {
  id?: number;
  request_id: string;
  tenant_id: string | null;
  tenant_name?: string | null;
  api_key_id: string | null;
  upstream_id: string | null;
  upstream_name?: string | null;
  method: string;
  path: string;
  status_code: number;
  latency_ms: number;
  rate_limited: boolean;
  circuit_state: CircuitState | 'NONE';
  error_message: string | null;
  created_at: string;
}

export interface TenantBreakdown {
  tenant_id: string | null;
  tenant_name: string;
  total_requests: number;
  rate_limited_count: number;
  error_count: number;
  avg_latency_ms: number;
  p95_latency_ms: number;
}

export interface AnalyticsSummary {
  window: string;
  total_requests: number;
  rps: number;
  error_rate: number;
  rate_limited_count: number;
  rate_limited_rate: number;
  p50_latency_ms: number;
  p95_latency_ms: number;
  p99_latency_ms: number;
  avg_latency_ms: number;
  top_tenants: TenantBreakdown[];
}

export interface TimeseriesPoint {
  bucket: string;
  total: number;
  status_2xx: number;
  status_4xx: number;
  status_429: number;
  status_5xx: number;
  p50_latency_ms: number;
  p95_latency_ms: number;
  p99_latency_ms: number;
}

export type LiveStreamEvent =
  | {
      type: 'request';
      data: RequestLogEvent;
    }
  | {
      type: 'circuit_change';
      data: {
        upstream_id: string;
        upstream_name: string;
        previous_state: CircuitState;
        new_state: CircuitState;
        timestamp: string;
      };
    }
  | {
      type: 'heartbeat';
      data: { timestamp: string };
    };
