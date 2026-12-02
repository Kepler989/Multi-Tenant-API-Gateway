import { useCallback, useEffect, useState } from 'react';
import type {
  AnalyticsSummary,
  ApiKeyRecord,
  CircuitStatus,
  LiveStreamEvent,
  RequestLogEvent,
  Tenant,
  TimeseriesPoint,
} from '@gateway/shared';
import { Radio, RefreshCw, Server } from 'lucide-react';
import { api } from './api/client';
import { CircuitBreakerPanel } from './components/CircuitBreakerPanel';
import { KpiCards } from './components/KpiCards';
import { LiveLogTable } from './components/LiveLogTable';
import { TenantsAndKeysPanel } from './components/TenantsAndKeysPanel';
import { TrafficCharts } from './components/TrafficCharts';
import { useLiveStream } from './hooks/useLiveStream';

type TimeWindow = '5m' | '1h' | '24h';

export default function App() {
  const [windowKey, setWindowKey] = useState<TimeWindow>('1h');
  const [summary, setSummary] = useState<AnalyticsSummary | null>(null);
  const [series, setSeries] = useState<TimeseriesPoint[]>([]);
  const [logs, setLogs] = useState<RequestLogEvent[]>([]);
  const [circuits, setCircuits] = useState<CircuitStatus[]>([]);
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [apiKeys, setApiKeys] = useState<ApiKeyRecord[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadAnalytics = useCallback(async () => {
    const bucket = windowKey === '5m' ? '10s' : windowKey === '24h' ? '1h' : '1m';
    try {
      const [sum, ts, logRes, cbRes] = await Promise.all([
        api.getSummary(windowKey),
        api.getTimeseries(windowKey, bucket),
        api.getLogs(40),
        api.getCircuits(),
      ]);
      setSummary(sum);
      setSeries(ts.series);
      setLogs(logRes.logs);
      setCircuits(cbRes.circuits);
      setLoadError(null);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : 'Failed to connect to Gateway API'
      );
    }
  }, [windowKey]);

  const loadControlPlane = useCallback(async () => {
    try {
      const [tRes, kRes] = await Promise.all([
        api.getTenants(),
        api.getApiKeys(),
      ]);
      setTenants(tRes.tenants);
      setApiKeys(kRes.api_keys);
    } catch {
      // Handled by loadError in loadAnalytics
    }
  }, []);

  useEffect(() => {
    void loadAnalytics();
    void loadControlPlane();
    const timer = window.setInterval(() => {
      void loadAnalytics();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [loadAnalytics, loadControlPlane]);

  const handleLiveEvent = useCallback(
    (event: LiveStreamEvent) => {
      if (event.type === 'request') {
        setLogs((prev) => [event.data, ...prev].slice(0, 50));
      } else if (event.type === 'circuit_change') {
        void api.getCircuits().then((r) => setCircuits(r.circuits)).catch(() => {});
      }
    },
    []
  );

  const streamStatus = useLiveStream(handleLiveEvent);

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-20 border-b border-slate-800 bg-slate-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400 ring-1 ring-sky-500/30">
              <Server className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-bold tracking-tight text-white">
                Multi-Tenant API Gateway
              </h1>
              <p className="text-xs text-slate-400">
                Redis Sliding-Window · Circuit Breakers · Async Telemetry
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <span
              className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${
                streamStatus === 'connected'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                  : streamStatus === 'connecting'
                    ? 'border-amber-500/30 bg-amber-500/10 text-amber-400'
                    : 'border-rose-500/30 bg-rose-500/10 text-rose-400'
              }`}
            >
              <Radio className="h-3.5 w-3.5" />
              SSE {streamStatus}
            </span>

            <div className="flex rounded-lg border border-slate-800 bg-slate-900 p-0.5 text-xs">
              {(['5m', '1h', '24h'] as const).map((w) => (
                <button
                  key={w}
                  onClick={() => setWindowKey(w)}
                  className={`rounded-md px-2.5 py-1 font-medium transition ${
                    windowKey === w
                      ? 'bg-sky-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {w}
                </button>
              ))}
            </div>

            <button
              onClick={() => {
                void loadAnalytics();
                void loadControlPlane();
              }}
              className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6">
        {loadError && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-300">
            <strong>Gateway connection error:</strong> {loadError}
          </div>
        )}

        <KpiCards summary={summary} />

        <TrafficCharts series={series} />

        <CircuitBreakerPanel
          circuits={circuits}
          onRefresh={() => void loadAnalytics()}
        />

        <TenantsAndKeysPanel
          tenants={tenants}
          apiKeys={apiKeys}
          onRefresh={() => void loadControlPlane()}
        />

        <LiveLogTable logs={logs} />
      </main>
    </div>
  );
}
