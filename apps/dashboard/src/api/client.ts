import type {
  AnalyticsSummary,
  ApiKeyRecord,
  CircuitStatus,
  CreateApiKeyResponse,
  RequestLogEvent,
  RotateApiKeyResponse,
  Tenant,
  TimeseriesPoint,
} from '@gateway/shared';

export const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || 'http://localhost:8080';
export const ADMIN_SECRET =
  import.meta.env.VITE_ADMIN_SECRET || 'dev-admin-secret';
export const MOCK_UPSTREAM_URL =
  import.meta.env.VITE_MOCK_UPSTREAM_URL || 'http://localhost:9000';

async function adminFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'X-Admin-Secret': ADMIN_SECRET,
    ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(init?.headers as Record<string, string> | undefined),
  };

  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`API ${res.status}: ${text || res.statusText}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  getSummary: (window: string) =>
    adminFetch<AnalyticsSummary>(`/admin/analytics/summary?window=${window}`),

  getTimeseries: (window: string, bucket: string) =>
    adminFetch<{ series: TimeseriesPoint[] }>(
      `/admin/analytics/timeseries?window=${window}&bucket=${bucket}`
    ),

  getLogs: (limit = 50, tenantId?: string, status?: string) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (tenantId) params.set('tenantId', tenantId);
    if (status) params.set('status', status);
    return adminFetch<{ logs: RequestLogEvent[] }>(
      `/admin/analytics/logs?${params.toString()}`
    );
  },

  getTenants: () => adminFetch<{ tenants: Tenant[] }>('/admin/tenants'),

  createTenant: (body: {
    name: string;
    slug: string;
    plan: string;
    rate_limit_rpm: number;
  }) =>
    adminFetch<{ tenant: Tenant }>('/admin/tenants', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateTenant: (
    id: string,
    body: Partial<Pick<Tenant, 'rate_limit_rpm' | 'is_active' | 'plan'>>
  ) =>
    adminFetch<{ tenant: Tenant }>(`/admin/tenants/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  deleteTenant: (id: string) =>
    adminFetch<{ tenant: Tenant }>(`/admin/tenants/${id}`, {
      method: 'DELETE',
    }),

  getApiKeys: (tenantId?: string) =>
    adminFetch<{ api_keys: ApiKeyRecord[] }>(
      `/admin/api-keys${tenantId ? `?tenantId=${tenantId}` : ''}`
    ),

  createApiKey: (tenant_id: string, name: string) =>
    adminFetch<CreateApiKeyResponse>('/admin/api-keys', {
      method: 'POST',
      body: JSON.stringify({ tenant_id, name }),
    }),

  rotateApiKey: (id: string, grace_period_seconds = 900) =>
    adminFetch<RotateApiKeyResponse>(`/admin/api-keys/${id}/rotate`, {
      method: 'POST',
      body: JSON.stringify({ grace_period_seconds }),
    }),

  revokeApiKey: (id: string) =>
    adminFetch<{ key: ApiKeyRecord }>(`/admin/api-keys/${id}`, {
      method: 'DELETE',
    }),

  getCircuits: () =>
    adminFetch<{ circuits: CircuitStatus[] }>('/admin/circuits'),

  resetCircuit: (upstreamId: string) =>
    adminFetch<{ circuit: CircuitStatus }>(
      `/admin/circuits/${upstreamId}/reset`,
      { method: 'POST', body: '{}' }
    ),

  getChaos: async () => {
    const res = await fetch(`${MOCK_UPSTREAM_URL}/chaos`);
    if (!res.ok) throw new Error('Mock upstream unreachable');
    return res.json() as Promise<{
      delayMs: number;
      failureRate: number;
      statusCode: number;
    }>;
  },

  setChaos: async (body: {
    delayMs?: number;
    failureRate?: number;
    statusCode?: number;
  }) => {
    const res = await fetch(`${MOCK_UPSTREAM_URL}/chaos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error('Failed to update mock upstream chaos');
    return res.json();
  },
};
