import { useState } from 'react';
import type { ApiKeyRecord, Tenant } from '@gateway/shared';
import { Check, Copy, KeyRound, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { api } from '../api/client';

interface TenantsAndKeysPanelProps {
  tenants: Tenant[];
  apiKeys: ApiKeyRecord[];
  onRefresh: () => void;
}

export function TenantsAndKeysPanel({
  tenants,
  apiKeys,
  onRefresh,
}: TenantsAndKeysPanelProps) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [rpm, setRpm] = useState(60);
  const [newKeyTenantId, setNewKeyTenantId] = useState('');
  const [newKeyName, setNewKeyName] = useState('');
  const [revealedRawKey, setRevealedRawKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCreateTenant = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const normalizedSlug =
        slug.trim() ||
        name
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/(^-|-$)/g, '');
      await api.createTenant({
        name: name.trim(),
        slug: normalizedSlug,
        plan: 'standard',
        rate_limit_rpm: Number(rpm),
      });
      setName('');
      setSlug('');
      setRpm(60);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create tenant');
    }
  };

  const handleUpdateRpm = async (tenant: Tenant, delta: number) => {
    setError(null);
    try {
      const next = Math.max(5, tenant.rate_limit_rpm + delta);
      await api.updateTenant(tenant.id, { rate_limit_rpm: next });
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update tenant');
    }
  };

  const handleDeleteTenant = async (tenant: Tenant) => {
    setError(null);
    try {
      await api.deleteTenant(tenant.id);
      if (newKeyTenantId === tenant.id) {
        setNewKeyTenantId('');
      }
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete tenant');
    }
  };

  const handleMintKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const targetTenantId = newKeyTenantId || tenants[0]?.id;
    if (!targetTenantId) return;
    try {
      const res = await api.createApiKey(
        targetTenantId,
        newKeyName.trim() || 'default-key'
      );
      setRevealedRawKey(res.raw_key);
      setNewKeyName('');
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to mint key');
    }
  };

  const handleRotate = async (keyId: string) => {
    setError(null);
    try {
      const res = await api.rotateApiKey(keyId, 900);
      setRevealedRawKey(res.raw_key);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to rotate key');
    }
  };

  const handleRevoke = async (keyId: string) => {
    setError(null);
    try {
      await api.revokeApiKey(keyId);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke key');
    }
  };

  const copyKey = async () => {
    if (!revealedRawKey) return;
    await navigator.clipboard.writeText(revealedRawKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}

      {revealedRawKey && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
              New API Key Created (Copy now — only shown once)
            </div>
            <code className="mt-1 block break-all text-sm font-mono text-white">
              {revealedRawKey}
            </code>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={copyKey}
              className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5" /> Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" /> Copy Key
                </>
              )}
            </button>
            <button
              onClick={() => setRevealedRawKey(null)}
              className="rounded-lg border border-slate-700 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Tenants */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <h3 className="mb-3 text-sm font-semibold text-white">
            Tenants & Sliding-Window Quotas
          </h3>
          <form
            onSubmit={handleCreateTenant}
            className="mb-4 flex flex-wrap gap-2"
          >
            <input
              type="text"
              required
              placeholder="Tenant name (e.g. Acme)"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none"
            />
            <input
              type="number"
              min={1}
              value={rpm}
              onChange={(e) => setRpm(Number(e.target.value))}
              className="w-24 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
              title="Requests per minute"
            />
            <button
              type="submit"
              className="flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500"
            >
              <Plus className="h-3.5 w-3.5" /> Add Tenant
            </button>
          </form>

          <div className="space-y-2">
            {tenants.map((t) => (
              <div
                key={t.id}
                className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2.5 text-xs"
              >
                <div>
                  <div className="font-medium text-white">{t.name}</div>
                  <div className="text-slate-400">
                    slug: <code>{t.slug}</code> · plan: {t.plan}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => handleUpdateRpm(t, -10)}
                    className="rounded border border-slate-700 px-2 py-0.5 text-slate-300 hover:bg-slate-800"
                  >
                    -10
                  </button>
                  <span className="min-w-[68px] text-center font-mono font-semibold text-sky-300">
                    {t.rate_limit_rpm} RPM
                  </span>
                  <button
                    onClick={() => handleUpdateRpm(t, 10)}
                    className="rounded border border-slate-700 px-2 py-0.5 text-slate-300 hover:bg-slate-800"
                  >
                    +10
                  </button>
                  <button
                    onClick={() => handleDeleteTenant(t)}
                    title="Delete tenant and its API keys"
                    className="flex items-center gap-1 rounded border border-rose-500/30 px-2 py-0.5 text-rose-300 hover:bg-rose-500/15"
                  >
                    <Trash2 className="h-3 w-3" /> Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* API Keys */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="mb-3 flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-amber-400" />
            <h3 className="text-sm font-semibold text-white">
              API Keys (Hashed HMAC-SHA256 & Rotation)
            </h3>
          </div>

          <form onSubmit={handleMintKey} className="mb-4 flex flex-wrap gap-2">
            <select
              value={newKeyTenantId || tenants[0]?.id || ''}
              onChange={(e) => setNewKeyTenantId(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
            >
              {tenants.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
            <input
              type="text"
              placeholder="Key label (e.g. prod-web)"
              value={newKeyName}
              onChange={(e) => setNewKeyName(e.target.value)}
              className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={tenants.length === 0}
              className="flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" /> Mint Key
            </button>
          </form>

          <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
            {apiKeys.map((k) => (
              <div
                key={k.id}
                className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs"
              >
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-white">{k.name}</span>
                    <span className="text-slate-400">({k.tenant_name})</span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                        k.status === 'active'
                          ? 'bg-emerald-500/15 text-emerald-400'
                          : k.status === 'rotating'
                            ? 'bg-amber-500/15 text-amber-400'
                            : 'bg-rose-500/15 text-rose-400'
                      }`}
                    >
                      {k.status}
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                    {k.key_prefix}••••••••
                    {k.expires_at && k.status === 'rotating' && (
                      <span className="ml-2 text-amber-400">
                        expires {new Date(k.expires_at).toLocaleTimeString()}
                      </span>
                    )}
                  </div>
                </div>

                {k.status !== 'revoked' && (
                  <div className="flex items-center gap-1.5">
                    {k.status === 'active' && (
                      <button
                        onClick={() => handleRotate(k.id)}
                        title="Rotate key (15m grace window)"
                        className="flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-slate-200 hover:bg-slate-800"
                      >
                        <RefreshCw className="h-3 w-3" /> Rotate
                      </button>
                    )}
                    <button
                      onClick={() => handleRevoke(k.id)}
                      title="Revoke immediately"
                      className="flex items-center gap-1 rounded border border-rose-500/30 px-2 py-1 text-rose-300 hover:bg-rose-500/15"
                    >
                      <Trash2 className="h-3 w-3" /> Revoke
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
