import { useEffect, useState } from 'react';
import type { CircuitState, CircuitStatus } from '@gateway/shared';
import { Flame, RotateCcw, ShieldCheck } from 'lucide-react';
import { api } from '../api/client';

interface CircuitBreakerPanelProps {
  circuits: CircuitStatus[];
  onRefresh: () => void;
}

const STATE_STYLES: Record<CircuitState, string> = {
  CLOSED: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
  HALF_OPEN: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
  OPEN: 'bg-rose-500/15 text-rose-400 border-rose-500/30',
};

export function CircuitBreakerPanel({
  circuits,
  onRefresh,
}: CircuitBreakerPanelProps) {
  const [chaos, setChaos] = useState<{
    delayMs: number;
    failureRate: number;
  } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    api
      .getChaos()
      .then((c) => setChaos({ delayMs: c.delayMs, failureRate: c.failureRate }))
      .catch(() => setChaos(null));
  }, []);

  const handleReset = async (upstreamId: string) => {
    setBusyId(upstreamId);
    try {
      await api.resetCircuit(upstreamId);
      onRefresh();
    } finally {
      setBusyId(null);
    }
  };

  const applyChaosPreset = async (delayMs: number, failureRate: number) => {
    try {
      await api.setChaos({ delayMs, failureRate, statusCode: 500 });
      setChaos({ delayMs, failureRate });
    } catch {
      // Ignore if mock upstream not reachable
    }
  };

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-sky-400" />
          <h3 className="text-sm font-semibold text-white">
            Upstream Circuit Breakers
          </h3>
        </div>

        {chaos && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="flex items-center gap-1 text-slate-400">
              <Flame className="h-3.5 w-3.5 text-amber-400" />
              Mock Chaos:
            </span>
            <button
              onClick={() => applyChaosPreset(25, 0)}
              className={`rounded-md border px-2 py-1 transition ${
                chaos.failureRate === 0 && chaos.delayMs <= 50
                  ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                  : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              Healthy (25ms)
            </button>
            <button
              onClick={() => applyChaosPreset(450, 0.2)}
              className={`rounded-md border px-2 py-1 transition ${
                chaos.delayMs > 100 && chaos.failureRate < 1
                  ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                  : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              Slow + 20% Fail
            </button>
            <button
              onClick={() => applyChaosPreset(20, 1)}
              className={`rounded-md border px-2 py-1 transition ${
                chaos.failureRate === 1
                  ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                  : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              100% 500s (Trip CB)
            </button>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {circuits.map((cb) => (
          <div
            key={cb.upstream_id}
            className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3"
          >
            <div>
              <div className="flex items-center gap-2">
                <span className="font-medium text-white">
                  {cb.upstream_name}
                </span>
                <span
                  className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                    STATE_STYLES[cb.state]
                  }`}
                >
                  {cb.state}
                </span>
              </div>
              <div className="mt-1 text-xs text-slate-400">
                <code className="text-slate-300">{cb.path_prefix}</code> →{' '}
                {cb.target_url}
              </div>
              <div className="mt-1 text-[11px] text-slate-500">
                Failures: {cb.failure_count}/{cb.failure_threshold} · Half-open
                probes: {cb.half_open_successes}/{cb.half_open_max_requests}
              </div>
            </div>

            <button
              onClick={() => handleReset(cb.upstream_id)}
              disabled={busyId === cb.upstream_id || cb.state === 'CLOSED'}
              className="flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset
            </button>
          </div>
        ))}
        {circuits.length === 0 && (
          <div className="text-xs text-slate-500">
            No active upstreams configured.
          </div>
        )}
      </div>
    </div>
  );
}
